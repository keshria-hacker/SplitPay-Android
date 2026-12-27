package com.splitpay.app.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.splitpay.app.MainActivity

/**
 * Foreground service that keeps the on-phone order host alive while the app
 * is in the background, with a persistent notification that says hosting is
 * on (and the LAN address). Android stops background sockets otherwise.
 *
 * Started by [HostController.start]; stopped from Settings or the
 * notification's Stop action.
 */
class HostService : Service() {

    private val connectivity by lazy { getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager }
    private var monitoring = false
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onLost(network: Network) {
            checkNetwork(network, null)
        }

        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            checkNetwork(network, properties)
        }

        private fun checkNetwork(network: Network, properties: LinkProperties?) {
            val host = HostController.host(this@HostService)
            val lan = host.wifi ?: return
            if (network == lan.network && (properties == null || properties.linkAddresses.none { it.address == lan.address })) {
                HostController.stop(this@HostService)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            HostController.stop(this)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        val host = HostController.host(this)
        // Only the merchant starts the socket. A queued service intent must
        // never restart hosting after Stop or migrate it to a different LAN.
        if (!host.isRunning()) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        try {
            startForegroundCompat(host.origin())
            if (!monitoring) {
                val request = NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .build()
                connectivity.registerNetworkCallback(request, callback)
                monitoring = true
                if (host.wifi != LocalNetwork.wifi(this)) HostController.stop(this)
            }
        } catch (_: RuntimeException) {
            HostController.stop(this)
        }
        return START_NOT_STICKY
    }

    private fun startForegroundCompat(origin: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Order hosting", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, HostService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val text = if (origin.isNotBlank()) "Paying in a browser on this Wi-Fi: $origin" else "Preparing…"
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("SplitPay is hosting orders")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(0, "Stop hosting", stop)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    // Android 15+ limits how long a dataSync service may run in the background.
    override fun onTimeout(startId: Int, fgsType: Int) {
        HostController.stop(this)
    }

    override fun onDestroy() {
        if (monitoring) connectivity.unregisterNetworkCallback(callback)
        HostController.host(this).stop()
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "splitpay_host"
        const val NOTIFICATION_ID = 7801
        const val ACTION_STOP = "com.splitpay.app.action.STOP_HOST"
    }
}
