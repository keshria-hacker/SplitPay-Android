package com.splitpay.app.service

import android.app.Notification
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationManagerCompat

data class PaymentCredit(
    val amount: Double,
    val utr: String,
    val sender: String,
    val packageName: String,
    val timestamp: Long = System.currentTimeMillis()
)

object PaymentNotificationHub {
    @Volatile
    var onCreditReceived: ((PaymentCredit) -> Unit)? = null

    fun isAccessGranted(context: Context): Boolean {
        return NotificationManagerCompat.getEnabledListenerPackages(context)
            .contains(context.packageName)
    }
}

/**
 * On-device background notification listener for real-time payment verification.
 * Monitors push notifications from banking and UPI apps to automatically
 * detect and verify received credits without any external servers or SMS gateways.
 */
class PaymentNotificationService : NotificationListenerService() {

    companion object {
        private val ALLOWED_PACKAGES = setOf(
            // UPI Apps
            "com.google.android.apps.nbu.paisa.user", // Google Pay
            "com.phonepe.app",                        // PhonePe
            "net.one97.paytm",                        // Paytm
            "in.org.npci.upiapp",                     // BHIM
            "com.dreamplug.androidapp",               // CRED
            "in.amazon.mshop.android.shopping",       // Amazon Pay
            "com.amazon.mShop.android.shopping",
            "com.whatsapp",                           // WhatsApp
            "com.mobikwik_new",                       // MobiKwik
            "com.freecharge.android",                 // Freecharge

            // Major Indian Banks
            "com.sbi.upi",                            // SBI
            "com.sbi.lotusintouch",                   // YONO SBI
            "com.snapwork.hdfc",                      // HDFC Mobile
            "com.hdfcbank.payzapp",                   // PayZapp
            "com.csam.icici.bank.imobile",            // iMobile ICICI
            "com.icicibank.pockets",                  // Pockets ICICI
            "com.axis.mobile",                        // Axis Mobile
            "com.upi.axispay",                        // Axis Pay
            "com.bankofbaroda.upi",                   // Baroda UPI
            "com.bankofbaroda.mconnect",              // bob World
            "com.canarabank.mobility",                // Canara ai1
            "com.msf.kbank.mobile",                   // Kotak Mobile
            "com.idfcfirstbank.optimus",              // IDFC FIRST
            "com.infrasoft.uboi",                     // Vyom Union Bank
            "com.infrasofttech.indianbank",           // IndOASIS

            // Default SMS Apps (for bank SMS credit notifications)
            "com.google.android.apps.messaging",
            "com.samsung.android.messaging"
        )

        private val CREDIT_KEYWORDS = Regex(
            "(?i)\\b(credited|received|deposited|sent you|paid you|transferred to|added to your a/c|added to a/c)\\b"
        )

        private val AMOUNT_REGEX = Regex(
            "(?i)(?:Rs\\.?|INR|₹)\\s*([0-9,]+(?:\\.[0-9]{1,2})?)"
        )

        private val UTR_REGEX = Regex(
            "(?i)(?:UPI\\s*(?:ref|reference|txn|id)?|Ref(?:erence)?\\s*(?:no|number)?|UTR)\\s*[:#-]?\\s*([0-9]{12})"
        )

        private val VPA_REGEX = Regex(
            "([a-zA-Z0-9._-]+@[a-zA-Z0-9]+)"
        )

        // Deduplication window to avoid double-processing the same alert
        private val recentCredits = LinkedHashMap<String, Long>()
        private const val DEDUP_WINDOW_MS = 60_000L
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return

        val pkg = sbn.packageName ?: return
        if (!ALLOWED_PACKAGES.contains(pkg)) return

        val extras = sbn.notification?.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()

        val fullText = "$title $text $bigText".trim()
        if (fullText.isEmpty()) return

        // 1. Must be a credit alert (not debit/transfer out)
        if (!CREDIT_KEYWORDS.containsMatchIn(fullText)) return

        // 2. Extract amount
        val amountMatch = AMOUNT_REGEX.find(fullText) ?: return
        val amountNum = amountMatch.groupValues[1].replace(",", "").toDoubleOrNull() ?: return
        if (amountNum <= 0.0) return

        // 3. Extract 12-digit UTR if present
        val utr = UTR_REGEX.find(fullText)?.groupValues?.get(1)
            ?: Regex("\\b([0-9]{12})\\b").find(fullText)?.groupValues?.get(1).orEmpty()

        // 4. Extract sender VPA if present
        val sender = VPA_REGEX.find(fullText)?.groupValues?.get(1).orEmpty()

        // Deduplicate
        val dedupKey = "$amountNum-$utr-${pkg}"
        val now = System.currentTimeMillis()
        synchronized(recentCredits) {
            val lastSeen = recentCredits[dedupKey]
            if (lastSeen != null && (now - lastSeen) < DEDUP_WINDOW_MS) {
                return
            }
            recentCredits[dedupKey] = now
            if (recentCredits.size > 50) {
                val oldest = recentCredits.keys.firstOrNull()
                if (oldest != null) recentCredits.remove(oldest)
            }
        }

        val credit = PaymentCredit(
            amount = amountNum,
            utr = utr,
            sender = sender,
            packageName = pkg,
            timestamp = now
        )

        // Dispatch to active app listener
        PaymentNotificationHub.onCreditReceived?.invoke(credit)
    }
}

