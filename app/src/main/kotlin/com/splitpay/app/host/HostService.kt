package com.splitpay.app.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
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

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            HostController.stop(this)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        val host = HostController.host(this)
        if (!host.isRunning()) {
            if (!host.start()) {
                stopSelf()
                return START_NOT_STICKY
            }
        }
        startForegroundCompat(host.origin())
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

    override fun onDestroy() {
        HostController.stop(this)
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "splitpay_host"
        const val NOTIFICATION_ID = 7801
        const val ACTION_STOP = "com.splitpay.app.action.STOP_HOST"
    }
}
