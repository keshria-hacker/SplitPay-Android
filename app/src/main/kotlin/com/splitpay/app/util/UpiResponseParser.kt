package com.splitpay.app.util

import android.content.Intent

/** Parsed fields returned by a UPI app after an intent payment. */
data class ParsedUpiResponse(
    val status: String?,
    val transactionId: String?,
    val approvalReference: String?,
    val message: String?,
)

object UpiResponseParser {

    fun parse(response: String?): ParsedUpiResponse {
        val fields = response.orEmpty()
            .split('&')
            .mapNotNull {
                val separator = it.indexOf('=')
                if (separator <= 0) null
                else it.substring(0, separator).trim().lowercase() to
                    it.substring(separator + 1).trim()
            }
            .toMap()

        fun field(vararg names: String): String? =
            names.firstNotNullOfOrNull { fields[it.lowercase()] }

        return ParsedUpiResponse(
            status = field("status")?.uppercase(),
            transactionId = field("txnid", "transactionid"),
            approvalReference = field("approvalrefno", "approvalref"),
            message = field("message", "msg"),
        )
    }

    /**
     * Extracts the response from intent extras or a data URI.
     *
     * Deliberately not a `parse(Intent?)` overload: `parse(null)` would then
     * be ambiguous between the String and Intent signatures.
     */
    fun parseIntent(intent: Intent?): ParsedUpiResponse {
        if (intent == null) return ParsedUpiResponse(null, null, null, null)

        // 1. "response" extra string
        val rawResponse = intent.getStringExtra("response")
        if (!rawResponse.isNullOrBlank()) {
            val parsed = parse(rawResponse)
            if (!parsed.status.isNullOrBlank()) return parsed
        }

        // 2. Data URI query string (some UPI apps return upi://response?status=SUCCESS&...)
        val query = intent.data?.query
        if (!query.isNullOrBlank()) {
            val parsed = parse(query)
            if (!parsed.status.isNullOrBlank()) return parsed
        }

        // 3. Direct extras (Status / txnId / ApprovalRefNo)
        val extras = intent.extras
        if (extras != null) {
            val status = extras.getString("Status") ?: extras.getString("status")
            val txnId = extras.getString("txnId") ?: extras.getString("txnid")
            val approvalRef = extras.getString("ApprovalRefNo") ?: extras.getString("approvalRefNo")
            val msg = extras.getString("responseCode") ?: extras.getString("message")
            if (!status.isNullOrBlank() || !txnId.isNullOrBlank()) {
                return ParsedUpiResponse(
                    status = status?.uppercase(),
                    transactionId = txnId,
                    approvalReference = approvalRef,
                    message = msg
                )
            }
        }

        return ParsedUpiResponse(null, null, null, null)
    }
}
