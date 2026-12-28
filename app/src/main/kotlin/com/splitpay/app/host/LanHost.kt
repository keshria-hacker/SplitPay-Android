package com.splitpay.app.host

import android.content.Context
import com.splitpay.app.util.PreferenceManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedWriter
import java.io.OutputStream
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.UUID
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicBoolean

/**
 * On-phone HTTP host for orders created in "This phone" mode.
 *
 * Listens on the phone's Wi-Fi address only (never inside the app), serves
 * one tiny HTML page per shared order at `/o/<token>` and a stylesheet at
 * `/o/static/receipt.css`. The page is plain HTML + CSS, no JavaScript, and
 * a payer can open it in any browser on the same Wi-Fi — no app, no laptop,
 * no internet.
 *
 * Security posture:
 *  • The token is random (128 bits) and only proves access to one order.
 *  • A report from the page is an alert, never settlement: the merchant's
 *    device (or bank statement) is what reconciles a part.
 *  • Requests are size-capped, no files are read from the network, and a
 *    cross-site POST is refused like the laptop gateway's payer page.
 */
class LanHost(private val context: Context, private val port: Int = DEFAULT_PORT) {

    private val prefs = PreferenceManager.getInstance(context)
    private var server: ServerSocket? = null
    private var thread: Thread? = null
    private val running = AtomicBoolean(false)
    private val orderLock = Any()

    @Volatile private var boundHost: String = ""

    @Volatile var wifi: LocalNetwork.Wifi? = null
        private set
    private var clientSocket: Socket? = null

    fun isRunning(): Boolean = running.get()

    /** Start listening. Idempotent; returns false when no address is bindable. */
    @Synchronized fun start(): Boolean {
        if (running.get()) return true
        val lan = LocalNetwork.wifi(context) ?: return false
        return try {
            val socket = ServerSocket()
            server = socket
            socket.reuseAddress = true
            socket.bind(InetSocketAddress(lan.address, port))
            wifi = lan
            boundHost = lan.address.hostAddress!!
            running.set(true)
            thread = Thread({ acceptLoop(socket) }, "splitpay-lan-host").apply {
                isDaemon = true
                start()
            }
            true
        } catch (e: Exception) {
            stop()
            false
        }
    }

    @Synchronized fun stop() {
        running.set(false)
        wifi = null
        try { clientSocket?.close() } catch (_: Exception) {}
        clientSocket = null
        try { server?.close() } catch (_: Exception) {}
        server = null
        thread?.interrupt()
        thread = null
    }

    /** Current LAN origin, e.g. "http://192.168.1.24:8787"; empty when stopped. */
    fun origin(): String = if (running.get()) "http://$boundHost:$port" else ""

    // ─── order registry ──────────────────────────────────────────────

    private fun orders(): JSONObject {
        val raw = prefs.lanOrders
        return try { if (raw.isBlank()) JSONObject() else JSONObject(raw) } catch (_: Exception) { JSONObject() }
    }

    private fun saveOrders(obj: JSONObject) = prefs.saveLanOrders(obj.toString())

    private fun partsOf(order: JSONObject): List<JSONObject> {
        val parts = order.optJSONArray("parts") ?: return emptyList()
        return (0 until parts.length()).mapNotNull { parts.optJSONObject(it) }
    }

    /**
     * Register (or refresh) one order's parts with the host.
     * @return the order's token, or null when the host is not running.
     */
    fun shareOrder(orderId: String, merchantName: String, amountPaise: Long, note: String, partsJson: String): String? {
        if (!running.get()) return null
        val parts = try { JSONArray(partsJson) } catch (_: Exception) { JSONArray() }
        if (parts.length() == 0 || parts.length() > 200) return null
        synchronized(orderLock) {
            val all = orders()
            val existing = all.optJSONObject(orderId)
            // A page refresh can carry an older snapshot than the HTTP worker.
            if (existing != null) {
                val old = partsOf(existing).associateBy { it.optInt("partNo") }
                for (i in 0 until parts.length()) {
                    val part = parts.getJSONObject(i)
                    val prior = old[part.optInt("partNo")] ?: continue
                    if (prior.optString("status") == "RECONCILED" ||
                        (prior.optString("status") == "OBSERVED" && part.optString("status") == "PENDING")
                    ) parts.put(i, prior)
                    else if (prior.has("eventId")) {
                        part.put("eventId", prior.getString("eventId"))
                        if (part.optString("utr").isBlank()) part.put("utr", prior.optString("utr"))
                    }
                }
            }
            val token = existing?.optString("token", "")?.takeIf { it.isNotBlank() }
                ?: UUID.randomUUID().toString().replace("-", "")
            val order = JSONObject().apply {
                put("id", orderId)
                put("token", token)
                put("merchantName", merchantName.take(80))
                put("amountPaise", amountPaise)
                put("note", note.take(120))
                put("parts", parts)
                put("cancelled", existing?.optBoolean("cancelled", false) ?: false)
                put("createdAt", existing?.optLong("createdAt") ?: System.currentTimeMillis())
            }
            // The open order refreshes every four seconds. Avoid a synchronous
            // preferences write when the visible payment page hasn't changed.
            if (existing != null && existing.toString() == order.toString()) return token
            all.put(orderId, order)
            // Limit the registry to 50 links without dropping pending reports.
            while (all.length() > 50) {
                val oldest = all.keys().asSequence()
                    .filter { key -> key != orderId && partsOf(all.getJSONObject(key)).none { it.has("eventId") } }
                    .minByOrNull { all.getJSONObject(it).optLong("createdAt") } ?: return null
                all.remove(oldest)
            }
            return if (saveOrders(all)) token else null
        }
    }

    fun markCancelled(orderId: String) {
        synchronized(orderLock) {
            val all = orders()
            val o = all.optJSONObject(orderId) ?: return
            o.put("cancelled", true)
            saveOrders(all)
        }
    }

    // A report and its delivery ID share one write. Reading never consumes it.
    fun pendingEvents(): String = synchronized(orderLock) {
        val all = orders()
        val out = JSONArray()
        for (key in all.keys()) {
            for (part in partsOf(all.getJSONObject(key))) {
                if (!part.has("eventId")) continue
                out.put(JSONObject().apply {
                    put("eventId", part.getString("eventId"))
                    put("type", "claim")
                    put("orderId", key)
                    put("partNo", part.getInt("partNo"))
                    put("utr", part.optString("utr"))
                    put("amountPaise", part.getLong("amountPaise"))
                })
            }
        }
        out.toString()
    }

    fun ackEvents(raw: String) {
        val ids = try { JSONArray(raw) } catch (_: Exception) { return }
        val accepted = (0 until ids.length()).map { ids.optString(it) }.toSet()
        synchronized(orderLock) {
            val all = orders()
            var changed = false
            for (key in all.keys()) {
                for (part in partsOf(all.getJSONObject(key))) {
                    if (part.has("eventId") && part.getString("eventId") in accepted) {
                        part.remove("eventId")
                        changed = true
                    }
                }
            }
            if (changed) saveOrders(all)
        }
    }

    private fun findByToken(token: String): JSONObject? {
        val all = orders()
        for (key in all.keys()) {
            val o = all.optJSONObject(key) ?: continue
            if (o.optString("token") == token) return o
        }
        return null
    }

    // ─── HTTP ────────────────────────────────────────────────────────

    private fun acceptLoop(socket: ServerSocket) {
        while (running.get()) {
            val client = try { socket.accept() } catch (_: Exception) { break }
            synchronized(this) {
                if (server !== socket) {
                    client.close()
                    return
                }
                clientSocket = client
            }
            try { handle(client) } catch (_: Exception) { /* one bad request never stops the host */ }
            finally { try { client.close() } catch (_: Exception) {} }
        }
    }

    private fun handle(client: Socket) {
        client.soTimeout = 5000
        val input = BufferedInputStream(client.getInputStream())
        val requestLine = readLine(input) ?: return
        val parts = requestLine.split(" ")
        if (parts.size < 2) return
        val method = parts[0].uppercase()
        val path = parts[1].substringBefore('?')
        val query = parts[1].substringAfter('?', "")
        var contentLength = 0
        var origin = ""
        var fetchSite = ""
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            val i = line.indexOf(':')
            if (i <= 0) continue
            val key = line.substring(0, i).trim().lowercase()
            val value = line.substring(i + 1).trim()
            when (key) {
                "content-length" -> contentLength = value.toIntOrNull() ?: 0
                "origin" -> origin = value
                "sec-fetch-site" -> fetchSite = value
            }
        }
        val body = if (method == "POST" && contentLength > 0 && contentLength <= MAX_FORM_BYTES) {
            ByteArray(contentLength).also { var read = 0
                while (read < contentLength) {
                    val n = input.read(it, read, contentLength - read)
                    if (n < 0) break
                    read += n
                }
                if (read < contentLength) return
            }.toString(Charsets.UTF_8)
        } else ""

        val out = client.getOutputStream()
        when {
            path == "/o/static/receipt.css" && (method == "GET" || method == "HEAD") ->
                sendResponse(out, 200, "text/css; charset=utf-8", PAGE_CSS)
            (method == "GET" || method == "HEAD") -> handleGet(out, path, query)
            (method == "POST" && path.startsWith("/o/") && path.endsWith("/claim")) ->
                handlePost(out, path, body, origin, fetchSite)
            else -> sendResponse(out, 405, "text/plain; charset=utf-8", "Method not allowed")
        }
    }

    private fun handleGet(out: OutputStream, path: String, query: String) {
        val token = path.removePrefix("/o/")
        if (path == "/o/" || token.contains("/") || token.contains("#")) {
            return sendResponse(out, 404, "text/html; charset=utf-8", errorPage("Link not found",
                "This payment link is not valid. Ask the merchant for a fresh one."))
        }
        val order = findByToken(token)
        if (order == null) {
            return sendResponse(out, 404, "text/html; charset=utf-8", errorPage("Link not found",
                "This payment link is not valid. Ask the merchant for a fresh one."))
        }
        sendResponse(out, 200, "text/html; charset=utf-8", pageFor(order, query))
    }

    private fun handlePost(out: OutputStream, path: String, body: String, origin: String, fetchSite: String) {
        if (path == "/o/static/receipt.css") return sendResponse(out, 405, "text/plain; charset=utf-8", "Method not allowed")
        if (!path.endsWith("/claim")) {
            return sendResponse(out, 404, "text/plain; charset=utf-8", "Not found")
        }
        if (isCrossSite(origin, fetchSite)) {
            return sendResponse(out, 403, "text/html; charset=utf-8", errorPage("Blocked", "Reports must be sent from this page."))
        }
        val token = path.removePrefix("/o/").substringBefore("/")
        val order = findByToken(token) ?: return sendResponse(out, 404, "text/html; charset=utf-8",
            errorPage("Link not found", "This payment link is not valid."))
        if (order.optBoolean("cancelled", false)) {
            return redirect(out, "/o/$token?err=ORDER_CANCELLED")
        }
        val form = parseForm(body)
        val partNo = form["partNo"]?.toIntOrNull() ?: return redirect(out, "/o/$token?err=INVALID")
        val utr = (form["utr"] ?: "").trim()
        if (utr.isNotEmpty() && !Regex("^\\d{12}$").matches(utr)) {
            return redirect(out, "/o/$token?err=INVALID_UTR")
        }
        val original = order.toString()
        val parts = order.optJSONArray("parts") ?: JSONArray()
        var found = false
        var settled = false
        var changed = false
        var clash = false
        for (i in 0 until parts.length()) {
            val p = parts.optJSONObject(i) ?: continue
            if (p.optInt("partNo") != partNo) {
                if (utr.isNotEmpty() && p.optString("utr") == utr) clash = true
                continue
            }
            found = true
            if (p.optString("status") == "RECONCILED") { settled = true; continue }
            val already = p.optString("status") == "OBSERVED"
            val addsUtr = utr.isNotEmpty() && p.optString("utr").isBlank()
            if (already && utr.isNotEmpty() && !addsUtr && p.optString("utr") != utr) clash = true
            if (!already || addsUtr) {
                p.put("status", "OBSERVED")
                if (utr.isNotEmpty()) p.put("utr", utr)
                p.put("eventId", UUID.randomUUID().toString())
                changed = true
            }
        }
        if (!found) return redirect(out, "/o/$token?err=NOT_FOUND")
        if (settled) return redirect(out, "/o/$token?err=ALREADY_SETTLED")
        if (clash) return redirect(out, "/o/$token?err=REFERENCE_ALREADY_USED")
        // A repeat report that adds nothing is silent: same as the gateway's
        // claimPart, so the merchant is not re-alerted for the same claim.
        if (!changed) return redirect(out, "/o/$token?claimed=1")
        order.put("parts", parts)
        // Compare the entire order under the lock so a late claim cannot undo
        // cancellation, reconciliation, or the acknowledgement of another part.
        val saved = synchronized(orderLock) {
            val all = orders()
            val id = order.getString("id")
            if (all.optJSONObject(id)?.toString() != original) false
            else saveOrders(all.put(id, order))
        }
        if (!saved) return sendResponse(out, 409, "text/html; charset=utf-8",
            errorPage("Report not saved", "Refresh this page and check the part. Do not pay again."))
        return redirect(out, "/o/$token?claimed=1")
    }

    private fun isCrossSite(origin: String, fetchSite: String): Boolean {
        if (origin.isNotEmpty()) {
            return origin != this.origin()
        }
        return fetchSite == "cross-site"
    }

    // ─── page ────────────────────────────────────────────────────────

    private fun pageFor(order: JSONObject, query: String = ""): String {
        val cancelled = order.optBoolean("cancelled", false)
        val parts = order.optJSONArray("parts") ?: JSONArray()
        val amount = money(order.optLong("amountPaise"))
        val merchant = escapeHtml(order.optString("merchantName").ifBlank { "Merchant" })
        val note = escapeHtml(order.optString("note"))

        val rows = StringBuilder()
        var observed = 0
        var reconciled = 0
        for (i in 0 until parts.length()) {
            val p = parts.optJSONObject(i) ?: continue
            val status = p.optString("status", "PENDING")
            if (status == "OBSERVED" || status == "RECONCILED") observed++
            if (status == "RECONCILED") reconciled++
            rows.append("<tr>")
                .append("<td data-label=\"Part\">").append(p.optInt("partNo")).append("</td>")
                .append("<td data-label=\"Amount\" class=\"num\">").append(money(p.optLong("amountPaise"))).append("</td>")
                .append("<td data-label=\"Paid to\" class=\"mono\">").append(escapeHtml(p.optString("accountVpa"))).append("</td>")
                .append("<td data-label=\"Status\"><span class=\"badge s-").append(status.lowercase()).append("\">")
                .append(escapeHtml(partStatusText(status))).append("</span></td>")
                .append("<td data-label=\"UTR\" class=\"mono\">").append(escapeHtml(p.optString("utr").ifBlank { "—" })).append("</td>")
                .append("</tr>")
        }

        val payBlock = if (cancelled) "" else payLinksBlock(order, parts)
        val claimBlock = if (cancelled || parts.length() == 0) "" else claimBlock(order)
        val cancelledBanner = if (cancelled)
            "<p class=\"banner warn\" role=\"alert\">This order was cancelled. Do not pay it.</p>" else ""
        val flash = if (cancelled) "" else flashBanner(query)

        return layout("$amount to ${merchant.trimEnd()}", """
<header class="head">
  <p class="eyebrow">Payment request</p>
  <h1>$merchant</h1>
  <p class="amount">$amount</p>
  <p class="meta">${parts.length()} ${if (parts.length() == 1) "part" else "parts"}${if (note.isNotBlank()) " · $note" else ""}</p>
  <p class="ref mono">${escapeHtml(order.optString("id"))}</p>
</header>
$cancelledBanner
$flash
<section class="progress">
  <p>$observed of ${parts.length()} parts reported · $reconciled verified</p>
  <progress aria-label="Parts reported" value="$observed" max="${parts.length()}">$observed of ${parts.length()} parts reported</progress>
</section>
$payBlock
<h2>Payment details</h2>
<table class="parts">
  <thead><tr><th>Part</th><th>Amount</th><th>Paid to</th><th>Status</th><th>UTR</th></tr></thead>
  <tbody>$rows</tbody>
</table>
$claimBlock
<p class="fine">This page never asks for your UPI PIN, card, or bank login, and SplitPay cannot see your account.</p>
""")
    }

    /** Banner for the ?claimed=1 / ?err=… flash the POST handlers redirect to. */
    private fun flashBanner(query: String): String {
        if (query.isBlank()) return ""
        val params = query.split("&").mapNotNull { pair ->
            val i = pair.indexOf('=')
            if (i < 0) null else URLDecoder.decode(pair.substring(0, i), "UTF-8") to URLDecoder.decode(pair.substring(i + 1), "UTF-8")
        }.toMap()
        if (params["claimed"] == "1") {
            return "<p class=\"banner ok\" role=\"status\">Reported. The merchant will check their bank statement — only that settles the part.</p>"
        }
        val msg = when (params["err"] ?: return "") {
            "INVALID_UTR" -> "That UTR should be exactly 12 digits. Check your UPI app and try again."
            "ALREADY_SETTLED" -> "That part is already settled."
            "REFERENCE_ALREADY_USED" -> "That UTR is already recorded on another part of this request."
            "NOT_FOUND" -> "That part is not on this request."
            else -> "That report could not be sent. Try again."
        }
        return "<p class=\"banner warn\" role=\"alert\">" + escapeHtml(msg) + "</p>"
    }

    private fun payLinksBlock(order: JSONObject, parts: JSONArray): String {
        val items = StringBuilder()
        for (i in 0 until parts.length()) {
            val p = parts.optJSONObject(i) ?: continue
            if (p.optString("status") in setOf("OBSERVED", "RECONCILED")) continue
            val uri = buildUpiUri(
                order.optString("merchantName"), p.optString("accountVpa"),
                p.optLong("amountPaise"), order.optString("note"), p.optInt("partNo"), parts.length()
            )
            items.append("<li><span class=\"pay-label\"><strong>Part ").append(p.optInt("partNo"))
                .append("</strong> · ").append(money(p.optLong("amountPaise")))
                .append(" <span class=\"mono small\">→ ").append(escapeHtml(p.optString("accountVpa"))).append("</span></span>")
                .append("<a class=\"button\" href=\"").append(escapeHtml(uri)).append("\">Pay ")
                .append(money(p.optLong("amountPaise"))).append("</a></li>")
        }
        if (items.isEmpty()) return ""
        return "<h2>Pay one part at a time</h2><p>Check the name and amount in your UPI app. After paying, return here to report the part. Check your bank history before retrying.</p><ul class=\"pay\">" + items + "</ul>"
    }

    private fun claimBlock(order: JSONObject): String {
        val parts = order.optJSONArray("parts") ?: JSONArray()
        val options = StringBuilder()
        for (i in 0 until parts.length()) {
            val p = parts.optJSONObject(i) ?: continue
            if (p.optString("status") == "RECONCILED") continue
            options.append("<option value=\"").append(p.optInt("partNo")).append("\">Part ")
                .append(p.optInt("partNo")).append(" · ")
                .append(money(p.optLong("amountPaise")))
                .append(if (p.optString("status") == "OBSERVED") " (already reported)" else "")
                .append("</option>")
        }
        if (options.isEmpty()) return ""
        val token = order.optString("token")
        return """
<h2>Already paid?</h2>
<form method="post" action="/o/$token/claim" class="claim">
  <label>Which part did you pay?
    <select name="partNo" required>$options</select>
  </label>
  <label>UTR from your UPI app <span class="hint">12 digits, optional but it helps a lot</span>
    <input name="utr" inputmode="numeric" autocomplete="off" maxlength="12" pattern="[0-9]{12}" placeholder="402312345678">
  </label>
  <button type="submit">I have paid this part</button>
  <p class="hint">This tells the merchant you paid. It does not settle the part by itself —
  only their bank statement does.</p>
</form>"""
    }

    private fun layout(title: String, body: String): String = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/o/static/receipt.css">
</head>
<body>
<main class="page">
$body
</main>
<footer class="foot">
  <p>SplitPay never holds money. A report here tells the merchant you paid;
  only their bank statement can confirm it.</p>
</footer>
</body>
</html>"""

    private fun errorPage(title: String, message: String): String = layout(title,
        "<h1>${escapeHtml(title)}</h1><p class=\"lede\">${escapeHtml(message)}</p>")

    private fun partStatusText(status: String): String = when (status) {
        "OBSERVED" -> "Reported"
        "RECONCILED" -> "Reconciled"
        "PENDING" -> "Waiting"
        else -> status
    }

    // ─── small helpers ───────────────────────────────────────────────

    private fun redirect(out: OutputStream, location: String) {
        val head = "HTTP/1.1 303 See Other\r\nLocation: $location\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        out.write(head.toByteArray(Charsets.US_ASCII))
        out.flush()
    }

    private fun readLine(input: BufferedInputStream): String? {
        val buf = StringBuilder()
        var b = input.read()
        if (b < 0) return null
        while (b >= 0) {
            if (b == '\r'.code) { input.read(); break }
            if (b == '\n'.code) break
            if (buf.length >= MAX_LINE) return null
            buf.append(b.toChar())
            b = input.read()
        }
        return buf.toString()
    }

    private fun parseForm(body: String): Map<String, String> {
        if (body.isBlank()) return emptyMap()
        return body.split("&").mapNotNull { pair ->
            val i = pair.indexOf('=')
            if (i < 0) null else {
                val k = URLDecoder.decode(pair.substring(0, i), "UTF-8")
                val v = URLDecoder.decode(pair.substring(i + 1), "UTF-8")
                k to v
            }
        }.toMap()
    }

    private fun escapeHtml(s: String): String = s.replace("&", "&amp;").replace("<", "&lt;")
        .replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&#39;")

    private fun money(paise: Long): String {
        val whole = paise / 100
        val fraction = paise % 100
        val s = whole.toString()
        val grouped = if (s.length > 3) {
            val last3 = s.takeLast(3)
            val rest = s.dropLast(3).reversed().chunked(2).joinToString(",").reversed()
            "$rest,$last3"
        } else s
        return "₹$grouped.${fraction.toString().padStart(2, '0')}"
    }

    private fun buildUpiUri(name: String, account: String, amountPaise: Long, note: String, partNo: Int, parts: Int): String {
        val pn = name.take(50)
        val am = amountPaise / 100
        val noteText = if (parts > 1) "${note.take(40)} Part $partNo/$parts" else note.take(40)
        return "upi://pay?pa=${urlEnc(account)}&pn=${urlEnc(pn)}&am=$am&cu=INR&tn=${urlEnc(noteText)}"
    }

    private fun urlEnc(s: String): String = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    companion object {
        const val DEFAULT_PORT = 8787
        private const val MAX_FORM_BYTES = 8 * 1024
        private const val MAX_LINE = 8 * 1024

        private const val PAGE_CSS = """/* SplitPay Wi-Fi order page */
:root{--ink:#151515;--muted:#575757;--line:#DDDDDD;--paper:#ffffff;--wash:#F6F6F5;--accent:#151515;--accent-ink:#ffffff;--ok-bg:#EEEEEE;--ok-ink:#151515;--warn-bg:#fbf1de;--warn-ink:#7a4500;--wait-bg:#F6F6F5;--wait-ink:#3b4455;--radius:16px}
@media (prefers-color-scheme:dark){:root{--ink:#FAFAFA;--muted:#B9B9B9;--line:#404040;--paper:#101010;--wash:#1C1C1C;--accent:#F5F5F5;--accent-ink:#101010;--ok-bg:#323232;--ok-ink:#FAFAFA;--warn-bg:#231b00;--warn-ink:#f3c486;--wait-bg:#262626;--wait-ink:#c6ccd6}}
*{box-sizing:border-box}
body{margin:0;padding:24px 16px 40px;background:var(--paper);color:var(--ink);font:17px/1.5 system-ui,sans-serif;-webkit-text-size-adjust:100%}
.page,.foot{max-width:680px;margin:0 auto}
.page{display:block;overflow-wrap:anywhere}
.head{background:var(--wash);border-radius:var(--radius);padding:20px}
.head .amount{color:var(--accent)}
h1{margin:4px 0 0;font-size:1.65rem;line-height:1.2}
h2{margin:36px 0 12px;font-size:1.05rem;letter-spacing:.02em;text-transform:uppercase;color:var(--muted)}
p{margin:8px 0}
.eyebrow{margin:0;font-size:.78rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.amount{margin:12px 0 6px;font-size:2.6rem;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.status{margin:0 0 10px}
.meta{color:var(--muted);font-size:.92rem}
.ref{color:var(--muted);font-size:.8rem}
.lede{color:var(--ink)}
.fine,.hint{color:var(--muted);font-size:.85rem}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em;word-break:break-all}
.small{font-size:.85rem}
.num{font-variant-numeric:tabular-nums;white-space:nowrap}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:.8rem;font-weight:600;background:var(--wait-bg);color:var(--wait-ink)}
.badge.s-observed,.badge.s-partially_observed{background:var(--warn-bg);color:var(--warn-ink)}
.badge.s-reconciled{background:var(--ok-bg);color:var(--ok-ink)}
.badge.s-created{background:var(--wait-bg);color:var(--wait-ink)}
.badge.s-cancelled{background:var(--warn-bg);color:var(--warn-ink)}
.badge.s-active,.badge.s-processing{background:var(--warn-bg);color:var(--warn-ink)}
.badge.s-initiated{background:var(--wait-bg);color:var(--wait-ink)}
.banner{margin:18px 0;padding:12px 14px;border-radius:var(--radius);border:1px solid transparent;font-size:.94rem}
.banner.ok{background:var(--ok-bg);color:var(--ok-ink);border-color:var(--ok-ink)}
.banner.warn{background:var(--warn-bg);color:var(--warn-ink);border-color:var(--warn-ink)}
.progress{margin:22px 0 4px}
progress{display:block;width:100%;height:10px;appearance:none;border:0;border-radius:999px;background:var(--wash);overflow:hidden}
progress::-webkit-progress-bar{background:var(--wash);border-radius:999px}
progress::-webkit-progress-value{background:var(--accent);border-radius:999px}
progress::-moz-progress-bar{background:var(--accent);border-radius:999px}
table.parts{width:100%;border-collapse:collapse;margin-top:8px}
table.parts th{text-align:left;font-size:.75rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:600;padding:8px 10px 8px 0;border-bottom:1px solid var(--line)}
table.parts td{padding:10px 10px 10px 0;border-bottom:1px solid var(--line);vertical-align:top}
table.parts tbody tr:last-child td{border-bottom:0}
ul.pay{list-style:none;margin:0;padding:0}
ul.pay li{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding:12px;margin-bottom:10px;border:1px solid var(--line);border-radius:var(--radius);background:var(--wash)}
.pay-label{font-size:.95rem}
a.button,.claim button{display:inline-block;padding:11px 16px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-ink);font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
a.button:focus-visible,.claim button:focus-visible,.claim input:focus-visible,.claim select:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.claim{display:grid;gap:14px;max-width:420px}
.claim label{display:grid;gap:6px;font-weight:600;font-size:.95rem}
.claim input,.claim select{font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--paper);color:var(--ink)}
.claim button{justify-self:stretch}
@media(max-width:560px){a.button{width:100%;text-align:center}.claim select,.claim input{min-width:0;width:100%}}
.foot{margin-top:40px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:.85rem}
@media (max-width:560px){body{padding:18px 14px 32px}.amount{font-size:2.15rem}table.parts thead{display:none}table.parts,table.parts tbody,table.parts tr,table.parts td{display:block;width:100%}table.parts tr{padding:12px;margin-bottom:10px;border:1px solid var(--line);border-radius:var(--radius)}table.parts td{display:flex;justify-content:space-between;gap:12px;padding:4px 0;border:0}table.parts td::before{content:attr(data-label);color:var(--muted);font-size:.8rem;letter-spacing:.04em;text-transform:uppercase;flex:0 0 auto}table.parts td:first-child::before{content:"Part"}}
@media print{:root{--ink:#000;--muted:#444;--paper:#fff;--wash:#fff;--line:#bbb}body{padding:0}a.button,.claim,.progress progress{display:none}.foot{border-top:0}}
"""
    }
}
