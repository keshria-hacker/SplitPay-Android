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
        val address = LocalNetwork.wifiAddress() ?: ""
        return JSONObject().apply {
            put("running", running)
            put("url", if (running) h.origin() else "")
            put("port", LanHost.DEFAULT_PORT)
            put("host", address)
            put("error", if (!running && address.isBlank()) "Not on Wi-Fi — connect to a network and try again" else "")
        }.toString()
    }

    @JavascriptInterface
    fun hostStart(): String {
        val started = HostController.start(context)
        return JSONObject().apply {
            put("running", started != null)
            put("url", started?.origin() ?: "")
            put("port", LanHost.DEFAULT_PORT)
            put("error", if (started == null) "Not on Wi-Fi — connect to a network and try again" else "")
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
    fun hostEvents(): String = host.drainEvents()
}
