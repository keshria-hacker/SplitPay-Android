package com.splitpay.app.host

import java.io.OutputStream

internal fun sendResponse(out: OutputStream, status: Int, contentType: String, body: String) {
    val bytes = body.toByteArray(Charsets.UTF_8)
    val head = "HTTP/1.1 $status ${reason(status)}\r\n" +
        "Content-Type: $contentType\r\n" +
        "Content-Length: ${bytes.size}\r\n" +
        "Cache-Control: no-store\r\n" +
        "X-Content-Type-Options: nosniff\r\n" +
        "X-Frame-Options: DENY\r\n" +
        "Referrer-Policy: no-referrer\r\n" +
        "X-Robots-Tag: noindex, nofollow\r\n" +
        "Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'\r\n" +
        "Connection: close\r\n\r\n"
    out.write(head.toByteArray(Charsets.US_ASCII))
    out.write(bytes)
    out.flush()
}

private fun reason(status: Int): String = when (status) {
    200 -> "OK"; 303 -> "See Other"; 403 -> "Forbidden"; 404 -> "Not Found"; 405 -> "Method Not Allowed"; else -> "Error"
}
