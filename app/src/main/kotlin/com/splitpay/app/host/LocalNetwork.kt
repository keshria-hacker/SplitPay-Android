package com.splitpay.app.host

import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Finds the phone's IPv4 address on the current Wi-Fi network.
 *
 * A LAN host is only reachable on the network this phone is joined to, so
 * the first non-loopback, non-link-local IPv4 address of an up interface
 * is the right answer in practice. Returns null when Wi-Fi is off.
 */
object LocalNetwork {

    fun wifiAddress(): String? {
        return try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            for (iface in interfaces) {
                if (!iface.isUp || iface.isLoopback) continue
                val name = iface.name.lowercase()
                if (name.startsWith("rmnet") || name.startsWith("tun") || name.startsWith("ppp")) continue
                for (addr in iface.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val host = addr.hostAddress ?: continue
                        if (host.startsWith("169.254.")) continue
                        return host
                    }
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }
}
