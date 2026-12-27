package com.splitpay.app.net

import android.webkit.JavascriptInterface
import com.splitpay.app.MainActivity
import com.splitpay.app.util.PreferenceManager
import com.splitpay.app.util.SecretStore
import com.splitpay.app.util.callJs
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/* ═══════════════════════════════════════════════════════════════════
   SplitPay — GatewayClient.kt

   The native half of opt-in "Connected mode". The WebView never sees the
   merchant API key and never performs a cross-origin fetch:

     JS  ──AndroidBridge.gateway*(requestId, …)──▶  GatewayClient
                                                    │  HTTPS only
                                                    ▼
                                              SplitPay Gateway

   1. THE KEY NEVER ENTERS THE WEBVIEW. It is stored encrypted in the
      Android Keystore (SecretStore) and injected here as a header.
   2. HTTPS ONLY. Cleartext is refused even though the app's network
      security config already blocks it, so a misconfigured self-hosted
      URL cannot silently downgrade the merchant key.
   3. Everything runs off the main thread; results are posted back to
      the WebView as onGatewayResult(requestId, ok, status, body).
   4. The gateway is optional. With no configuration every call fails
      fast and the app's existing offline flow is untouched.

   The payer paths (fetchOrder / claimPart) need only the order token
   that arrived inside the scanned QR, never the merchant key.
   ═══════════════════════════════════════════════════════════════════ */

class GatewayClient(private val activity: MainActivity) {

    private val prefs = PreferenceManager.getInstance(activity)
    private val secrets = SecretStore(activity, KEYSTORE_ALIAS)
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "splitpay-gateway").apply { isDaemon = true }
    }

    // ─── Configuration ────────────────────────────────────────────

    /** {url, merchantId, connected} — never the key itself. */
    @JavascriptInterface
    fun gatewayConfig(): String = JSONObject().apply {
        put("url", prefs.gatewayUrl)
        put("merchantId", prefs.gatewayMerchantId)
        put("connected", prefs.hasGatewayConfig && secrets.get(KEY_API_KEY).isNotBlank())
    }.toString()

    /**
     * Save the merchant's gateway URL + key pair. [apiKey] may be blank to
     * keep the existing key (e.g. after editing only the URL).
     * @return {ok, error?}
     */
    @JavascriptInterface
    fun gatewaySaveConfig(url: String, merchantId: String, apiKey: String): String {
        val base = url.trim().trimEnd('/')
        val id = merchantId.trim()
        val key = apiKey.trim()

        if (!isValidBaseUrl(base)) {
            return error("Gateway URL must be an https:// address")
        }
        if (!MERCHANT_ID.matches(id)) {
            return error("Merchant ID must be 12 lowercase hex characters")
        }
        if (key.isNotEmpty()) {
            if (!API_KEY.matches(key)) return error("That does not look like a SplitPay API key")
            if (!key.startsWith("spk_${id}_")) {
                return error("API key and merchant ID do not match")
            }
            if (!secrets.put(KEY_API_KEY, key)) {
                return error("Could not securely store the key on this device")
            }
        } else if (secrets.get(KEY_API_KEY).isBlank()) {
            return error("Enter the merchant API key")
        }

        prefs.gatewayUrl = base
        prefs.gatewayMerchantId = id
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    fun gatewayClearConfig(): String {
        prefs.clearGateway()
        secrets.remove(KEY_API_KEY)
        return JSONObject().put("ok", true).toString()
    }

    /** Round-trip test: GET /api/v1/merchant with the stored key. */
    @JavascriptInterface
    fun gatewayTest(requestId: String) {
        request(requestId, "GET", "/api/v1/merchant", null, needsKey = true)
    }

    // ─── Merchant calls ───────────────────────────────────────────

    @JavascriptInterface
    fun gatewayCreateOrder(requestId: String, amountRupees: String, note: String, merchantOrderId: String) {
        val body = JSONObject().apply {
            put("amountRupees", amountRupees.trim())
            put("note", note.trim().take(100))
            if (merchantOrderId.trim().isNotEmpty()) put("merchantOrderId", merchantOrderId.trim().take(64))
        }
        request(requestId, "POST", "/api/v1/orders", body, needsKey = true)
    }

    @JavascriptInterface
    fun gatewayListOrders(requestId: String) {
        request(requestId, "GET", "/api/v1/orders?limit=20", null, needsKey = true)
    }

    /**
     * Reconcile pasted entries. [dryRun] asks the gateway to decide without
     * writing, so the app can show the preview before the merchant commits.
     */
    @JavascriptInterface
    fun gatewayReconcile(requestId: String, orderId: String, entriesJson: String, dryRun: Boolean) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        val entries = try { JSONArray(entriesJson) } catch (_: Exception) {
            return fail(requestId, "Statement entries are malformed")
        }
        if (entries.length() == 0 || entries.length() > 200) {
            return fail(requestId, "Paste between 1 and 200 statement entries")
        }
        val body = JSONObject().put("entries", entries).put("dryRun", dryRun)
        request(requestId, "POST", "/api/v1/orders/$orderId/reconcile", body, needsKey = true)
    }

    /**
     * Reconcile an uploaded statement file. The gateway parses the CSV/TSV
     * (header aliases, quoted narration, ₹ and commas) and returns the same
     * matched/ambiguous/unmatched shape as the paste path.
     */
    @JavascriptInterface
    fun gatewayReconcileCsv(requestId: String, orderId: String, csv: String, dryRun: Boolean) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        if (csv.isBlank()) return fail(requestId, "The statement file is empty")
        if (csv.toByteArray(Charsets.UTF_8).size > MAX_STATEMENT_BYTES) {
            return fail(requestId, "The statement file is larger than 256 KB")
        }
        val body = JSONObject().put("csv", csv).put("dryRun", dryRun)
        request(requestId, "POST", "/api/v1/orders/$orderId/reconcile", body, needsKey = true)
    }

    /**
     * Merchant-device notification alert for one part of an order this
     * device created. Recorded as OBSERVED by the gateway (alert-only),
     * never as reconciled settlement.
     */
    @JavascriptInterface
    fun gatewayObservePart(requestId: String, orderId: String, partNo: Int, utr: String) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        val body = JSONObject().apply {
            put("partNo", partNo)
            if (utr.trim().isNotEmpty()) put("utr", utr.trim())
        }
        request(requestId, "POST", "/api/v1/orders/$orderId/observe", body, needsKey = true)
    }

    // ─── Payment sessions (YouPI Phase 1: the receiving-account slot) ──

    /** The order's sessions, oldest first; at most one per part. */
    @JavascriptInterface
    fun gatewayListSessions(requestId: String, orderId: String) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        request(requestId, "GET", "/api/v1/orders/$orderId/sessions", null, needsKey = true)
    }

    /**
     * Open the slot for one part. The gateway queues it when another part is
     * already using the same receiving account, so this is safe to tap in any
     * order.
     */
    @JavascriptInterface
    fun gatewayCreateSession(requestId: String, orderId: String, partNo: Int) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        if (partNo < 1 || partNo > 200) return fail(requestId, "Invalid part number")
        val body = JSONObject().put("partNo", partNo)
        request(requestId, "POST", "/api/v1/orders/$orderId/sessions", body, needsKey = true)
    }

    /** paid | observed | failed | cancel — the session's state machine. */
    @JavascriptInterface
    fun gatewaySessionAction(requestId: String, sessionId: String, action: String) {
        if (!SESSION_ID.matches(sessionId)) return fail(requestId, "Invalid session id")
        if (action !in SESSION_ACTIONS) return fail(requestId, "Invalid session action")
        request(requestId, "POST", "/api/v1/sessions/$sessionId/$action", null, needsKey = true)
    }

    @JavascriptInterface
    fun gatewayCancelOrder(requestId: String, orderId: String) {
        if (!ORDER_ID.matches(orderId)) return fail(requestId, "Invalid order id")
        request(requestId, "POST", "/api/v1/orders/$orderId/cancel", null, needsKey = true)
    }

    // ─── Payer calls (order token from the scanned QR) ────────────

    @JavascriptInterface
    fun gatewayFetchOrder(requestId: String, token: String) {
        if (!ORDER_TOKEN.matches(token.trim())) return fail(requestId, "Invalid order token")
        request(requestId, "GET", "/api/v1/order/${token.trim()}", null, needsKey = false)
    }

    /**
     * Payer claim. [txnRef] / [approvalRef] are whatever the UPI app returned
     * (12–35 printable characters). Anything else is dropped rather than
     * failing the claim: a missing reference must never block a part report.
     * The references are stored as evidence — never as proof of payment.
     */
    @JavascriptInterface
    fun gatewayClaimPart(
        requestId: String,
        token: String,
        partNo: Int,
        utr: String,
        txnRef: String,
        approvalRef: String,
    ) {
        if (!ORDER_TOKEN.matches(token.trim())) return fail(requestId, "Invalid order token")
        if (partNo < 1 || partNo > 200) return fail(requestId, "Invalid part number")
        val body = JSONObject().apply {
            put("partNo", partNo)
            if (utr.trim().isNotEmpty()) put("utr", utr.trim())
            val txn = txnRef.trim()
            if (TXN_REF.matches(txn)) put("txnRef", txn)
            val approval = approvalRef.trim()
            if (TXN_REF.matches(approval)) put("approvalRef", approval)
            put("via", "payer_app")
        }
        request(requestId, "POST", "/api/v1/order/${token.trim()}/claim", body, needsKey = false)
    }

    // Separate credentials for the phone's optional short-lived internet links.
    // Keep the origin and key together so changing the URL cannot forward a saved key.
    private fun relayConfig() = runCatching {
        JSONObject(secrets.get("internet_checkout"))
    }.getOrNull()

    @JavascriptInterface
    fun internetOrigin(): String = relayConfig()?.optString("origin").orEmpty()

    @JavascriptInterface
    fun internetForget() = secrets.remove("internet_checkout")

    @JavascriptInterface
    fun internetPair(requestId: String, origin: String, key: String) {
        if (!Regex("https://[a-z0-9-]+[.][a-z0-9-]+[.]workers[.]dev").matches(origin) ||
            !Regex("[a-f0-9]{64}").matches(key)) return fail(requestId, "Check the Worker address and setup key")
        val config = JSONObject().put("origin", origin).put("key", key)
        request(requestId, "POST", "/pair", JSONObject(), true, config)
    }

    @JavascriptInterface
    fun internetCall(requestId: String, origin: String, action: String, payload: String) {
        val config = relayConfig()
        if (config == null || config.optString("origin") != origin)
            return fail(requestId, "Connect the original internet host")
        if (action !in listOf("publish", "sync", "close") || payload.length > 8192)
            return fail(requestId, "Invalid link request")
        val body = runCatching { JSONObject(payload) }.getOrNull()
            ?: return fail(requestId, "Invalid request")
        request(requestId, "POST", "/$action", body, true, config)
    }

    // ─── Transport ────────────────────────────────────────────────

    private fun request(
        requestId: String,
        method: String,
        path: String,
        body: JSONObject?,
        needsKey: Boolean,
        relay: JSONObject? = null,
    ) {
        if (requestId.isBlank() || requestId.length > 80) return
        val base = relay?.getString("origin") ?: prefs.gatewayUrl
        val key = relay?.getString("key") ?: secrets.get(KEY_API_KEY)

        if (!isValidBaseUrl(base)) return fail(requestId, "Connected mode is not set up")
        if (needsKey && key.isBlank()) return fail(requestId, "Merchant key is missing — reconnect")

        executor.execute {
            var connection: HttpURLConnection? = null
            try {
                val url = URL(base + path)
                // Re-check the resolved URL, not just the stored string.
                if (!url.protocol.equals("https", ignoreCase = true)) {
                    return@execute fail(requestId, "Gateway must use HTTPS")
                }
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = method
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = READ_TIMEOUT_MS
                    instanceFollowRedirects = false
                    setRequestProperty("Accept", "application/json")
                    setRequestProperty("User-Agent", "SplitPay-Android")
                    if (needsKey) setRequestProperty("X-Merchant-Key", key)
                    if (body != null) {
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json")
                    }
                }
                connection = conn
                if (body != null) {
                    conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                }

                val status = conn.responseCode
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val text = stream?.bufferedReader()?.use { reader ->
                    val builder = StringBuilder()
                    var read = 0
                    while (true) {
                        val chunk = reader.read(CharArray(4096))
                        if (chunk < 0) break
                        builder.append(chunk, 0, chunk)
                        read += chunk
                        if (read > MAX_BODY_CHARS) break
                    }
                    builder.toString()
                }.orEmpty()

                val ok = status in 200..299
                if (ok && relay != null && path == "/pair") {
                    if (JSONObject(text).optString("protocol") != "splitpay-1")
                        return@execute fail(requestId, "This is not a SplitPay host")
                    if (!secrets.put("internet_checkout", relay.toString()))
                        return@execute fail(requestId, "Could not save the setup key securely")
                }
                publish(requestId, ok, status, text)
            } catch (e: Exception) {
                // Never include the key or URL query in the message.
                fail(requestId, "Gateway unreachable: ${e.javaClass.simpleName}")
            } finally {
                connection?.disconnect()
            }
        }
    }

    private fun publish(requestId: String, ok: Boolean, status: Int, body: String) {
        activity.binding.webView.post {
            activity.binding.webView.callJs("onGatewayResult", requestId, ok, status, body)
        }
    }

    private fun fail(requestId: String, message: String) {
        publish(
            requestId,
            false,
            0,
            JSONObject().put("error", message).put("code", "CLIENT_ERROR").toString(),
        )
    }

    private fun error(message: String): String =
        JSONObject().put("ok", false).put("error", message).toString()

    private fun isValidBaseUrl(value: String): Boolean {
        if (!value.startsWith("https://", ignoreCase = true) || value.length > 200) return false
        return try {
            val url = URL(value)
            url.protocol.equals("https", ignoreCase = true) && !url.host.isNullOrBlank() && url.query == null
        } catch (_: Exception) {
            false
        }
    }

    companion object {
        private const val KEYSTORE_ALIAS = "splitpay_gateway_key"
        private const val KEY_API_KEY = "gateway_api_key"
        private const val CONNECT_TIMEOUT_MS = 15_000
        private const val READ_TIMEOUT_MS = 20_000
        private const val MAX_BODY_CHARS = 256 * 1024
        private const val MAX_STATEMENT_BYTES = 256 * 1024

        private val MERCHANT_ID = Regex("^[a-f0-9]{12}$")
        private val API_KEY = Regex("^spk_[a-f0-9]{12}_[a-f0-9]{32}$")
        private val ORDER_TOKEN = Regex("^[a-f0-9]{32}$")
        private val ORDER_ID = Regex("^ord_[a-f0-9]{16}$")
        private val SESSION_ID = Regex("^ses_[a-f0-9-]{36}$")
        private val SESSION_ACTIONS = setOf("paid", "observed", "failed", "cancel")

    /** UPI app reference: 12–35 printable non-space characters (mirrors server). */
    private val TXN_REF = Regex("^[\\x21-\\x7E]{12,35}$")
    }
}
