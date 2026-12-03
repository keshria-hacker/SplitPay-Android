package com.splitpay.app.util

import android.net.Uri
import java.util.Locale

/* ═══════════════════════════════════════════════════════════════════
   SplitPay — UpiLinkBuilder.kt
   Builder pattern for `upi://pay` deep links.

   Pattern applied:
     • Builder: fluent setters + a single build() call.
     • Validation: build() returns null for invalid configs instead of
       throwing — caller can check for null without a try/catch.
     • Immutability: the built link is a val String, not mutated later.

   Parameter policy (mirrors packages/common/src/upi.js buildUpiUri):
     • Always emitted: pa, am (plus pn when a real name is known).
     • Emitted only when explicitly set: mode, mc, tn.
     • NEVER emitted: cu (INR is the UPI default, NPCI spec v1.1 §4) and
       tr (NPCI reserves transaction references for registered merchant
       acquirers — arbitrary refs make bank switches reject the payment
       after UPI PIN entry). Ledger references stay inside SplitPay.

   Before (scattered across bridge + JS):
     "upi://pay?pa=" + upi + "&am=" + amt + "&pn=" + ...

   After:
     UpiLinkBuilder()
       .payee(upiId, name)
       .amount(1500.0)
       .note("Invoice", part = 2, totalParts = 5)
       .build()   // → "upi://pay?pa=name@bank&am=1500.00&..."

   Spec: NPCI UPI Linking Specification v1.1 §4
   ═══════════════════════════════════════════════════════════════════ */

class UpiLinkBuilder {

    // ─── Parameters (backing fields) ──────────────────────────────

    private var pa: String  = ""      // Payee VPA      (required)
    private var pn: String  = ""      // Payee name     (optional)
    private var am: Double  = -1.0    // Amount ≥ 0     (required)
    private var tn: String  = ""      // Transaction note
    private var mode: String = ""     // QR mode: 02 static / 04 dynamic (optional)
    private var mc: String  = ""      // Merchant category code (optional)

    // ─── Fluent setters ───────────────────────────────────────────

    /**
     * Set payee Virtual Payment Address.
     * @throws nothing — validation happens in [build].
     */
    fun payee(upiId: String, name: String = ""): UpiLinkBuilder = apply {
        pa = upiId.trim()
        val cleanName = name.trim().take(50)
        pn = if (cleanName.equals("Merchant", ignoreCase = true)) "" else cleanName
    }

    fun amount(rupees: Double): UpiLinkBuilder = apply { am = rupees }

    /** Convenience overload for integer amounts (most common usage). */
    fun amount(rupees: Int): UpiLinkBuilder = amount(rupees.toDouble())

    /**
     * Build the transaction note.
     * If [part] > 0, the note is formatted as "[note] P{part}/{totalParts}"
     * so the payee's statement shows which installment this is.
     */
    fun note(
        text: String,
        part: Int = 0,
        totalParts: Int = 0,
    ): UpiLinkBuilder = apply {
        tn = buildString {
            val base = text.trim().replace(Regex("[^a-zA-Z0-9 ]"), " ").trim()
            if (base.isNotEmpty()) append(base.take(30))
            if (part > 0) {
                if (isNotEmpty()) append(" ")
                append("Part $part")
                if (totalParts > 0) append(" of $totalParts")
            }
        }.take(50)
    }

    /**
     * QR mode: "02" = static physical QR stand, "04" = dynamic physical
     * terminal display. Emitted only when explicitly set, matching the
     * canonical UPI builder — never copied from a scanned QR, because
     * changing the amount invalidates the QR's signature.
     */
    fun mode(mode: String): UpiLinkBuilder = apply { this.mode = mode.trim().take(2) }

    /**
     * Merchant category code (e.g. "5411" grocery, "5812" restaurant).
     * Emitted only when explicitly set. Ignored unless exactly four
     * digits, since scanned-QR metadata is untrusted input.
     */
    fun merchantCategoryCode(code: String): UpiLinkBuilder = apply {
        val clean = code.trim()
        mc = if (clean.matches(Regex("\\d{4}"))) clean else ""
    }

    // ─── Build ────────────────────────────────────────────────────

    /**
     * Build the UPI deep link.
     *
     * @return  A `upi://pay?...` string ready for an [Intent.ACTION_VIEW],
     *          or **null** if required fields are missing or invalid.
     */
    fun build(): String? {
        if (pa.isEmpty())      return null   // VPA required
        if (!pa.isValidUpi())  return null   // basic format check
        if (am < 0)            return null   // amount required
        if (am > 100_000)      return null   // sanity cap — ₹1 lakh max per link

        return Uri.Builder()
            .scheme("upi")
            .authority("pay")
            .apply {
                appendQueryParameter("pa", pa)
                if (pn.isNotEmpty()) appendQueryParameter("pn", pn)
                // FIX: String.format() without a Locale uses the device default.
                // On comma-decimal locales (de, ru, hi-IN variants…) that emitted
                // "am=1500,00", which UPI apps parse as 0 or reject outright —
                // a money-corrupting bug. NPCI spec v1.1 §4 requires a dot
                // decimal, so pin the formatting to Locale.US.
                appendQueryParameter("am", String.format(Locale.US, "%.2f", am))
                if (mode.isNotEmpty()) appendQueryParameter("mode", mode)
                if (mc.isNotEmpty()) appendQueryParameter("mc", mc)
                if (tn.isNotEmpty()) appendQueryParameter("tn", tn)
                // cu and tr are deliberately omitted — INR is the UPI default
                // and NPCI reserves tr for registered merchant acquirers.
            }
            .build()
            .toString()
    }

    /**
     * Build or throw [IllegalStateException] with a descriptive message.
     * Use only when you have pre-validated the inputs.
     */
    fun buildOrThrow(): String = build()
        ?: error("UpiLinkBuilder: invalid configuration — pa='$pa', am=$am")

    // ─── Companion factory ────────────────────────────────────────

    companion object {
        /**
         * Quick single-call builder for the most common case.
         */
        fun of(
            upiId: String,
            amount: Int,
            name: String = "",
            note: String = "",
            part: Int = 0,
            totalParts: Int = 0,
        ): String? = UpiLinkBuilder()
            .payee(upiId, name)
            .amount(amount)
            .note(note, part, totalParts)
            .build()
    }
}
