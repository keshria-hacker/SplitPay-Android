package com.splitpay.app.host

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * One process-wide [LanHost] plus the service that keeps it alive.
 * The bridge and the service both go through here so there is exactly one
 * listener per process.
 */
object HostController {

    @Volatile private var instance: LanHost? = null

    fun host(context: Context): LanHost {
        return instance ?: synchronized(this) {
            instance ?: LanHost(context.applicationContext).also { instance = it }
        }
    }

    /** Start the host and the foreground service. Returns the host or null. */
    fun start(context: Context): LanHost? {
        val host = host(context)
        if (!host.start()) return null
        try {
            val intent = Intent(context, HostService::class.java)
            ContextCompat.startForegroundService(context, intent)
        } catch (_: Exception) {
            // Service could not start (e.g. permission); the host still serves
            // while the activity is foregrounded.
        }
        return host
    }

    fun stop(context: Context) {
        host(context).stop()
        try { context.stopService(Intent(context, HostService::class.java)) } catch (_: Exception) {}
    }
}
