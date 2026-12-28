package com.splitpay.app.host

import android.content.Context
import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * JS bridge for the on-phone order host, exposed as `window.SplitPayHost`.
 * Mirrors the `SplitPayGateway` style: native does the socket work and the
 * web layer only asks for state changes.
 */
class HostBridge(private val context: Context) {

    private val host get() = HostController.host(context)

    @JavascriptInterface
    fun hostStatus(): String {
        val h = host
        val running = h.isRunning()
        val address = LocalNetwork.wifi(context)?.address?.hostAddress ?: ""
        return JSONObject().apply {
            put("running", running)
            put("url", if (running) h.origin() else "")
            put("port", LanHost.DEFAULT_PORT)
            put("host", address)
            put("error", if (!running && address.isBlank()) "Connect both phones to the same private Wi-Fi network." else "")
        }.toString()
    }

    @JavascriptInterface
    fun hostStart(): String {
        val started = HostController.start(context)
        return JSONObject().apply {
            put("running", started != null)
            put("url", started?.origin() ?: "")
            put("port", LanHost.DEFAULT_PORT)
            put("error", when {
                started != null -> ""
                LocalNetwork.wifi(context) == null -> "Connect both phones to the same private Wi-Fi network."
                else -> "Could not start hosting. Close other hosting apps and try again."
            })
        }.toString()
    }

    @JavascriptInterface
    fun hostStop(): String {
        HostController.stop(context)
        return JSONObject().put("running", false).toString()
    }

    @JavascriptInterface
    fun hostShareOrder(orderId: String, merchantName: String, amountPaise: Double, note: String, partsJson: String): String {
        val token = host.shareOrder(orderId, merchantName, amountPaise.toLong(), note, partsJson)
        return JSONObject().apply {
            put("token", token ?: "")
            put("url", if (token != null) host.origin() + "/o/" + token else "")
        }.toString()
    }

    @JavascriptInterface
    fun hostCancelOrder(orderId: String) = host.markCancelled(orderId)

    @JavascriptInterface
    fun hostEvents(): String = host.pendingEvents()

    @JavascriptInterface
    fun hostAckEvents(ids: String) = host.ackEvents(ids)
}
