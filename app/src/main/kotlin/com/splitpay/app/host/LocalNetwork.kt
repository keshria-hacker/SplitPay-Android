package com.splitpay.app.host

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.net.Inet4Address

/** A Wi-Fi LAN can work even if Android routes internet traffic over mobile data. */
object LocalNetwork {
    data class Wifi(val network: Network, val address: Inet4Address)

    @Suppress("DEPRECATION") // One-shot discovery; HostService monitors subsequent changes.
    fun wifi(context: Context): Wifi? {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return null
        return try {
            for (network in manager.allNetworks) {
                val caps = manager.getNetworkCapabilities(network) ?: continue
                if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) continue
                val links = manager.getLinkProperties(network) ?: continue
                for (link in links.linkAddresses) {
                    val ip = link.address
                    if (ip is Inet4Address && ip.isSiteLocalAddress) return Wifi(network, ip)
                }
            }
            null
        } catch (_: SecurityException) {
            null
        }
    }
}
