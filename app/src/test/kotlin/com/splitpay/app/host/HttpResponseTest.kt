package com.splitpay.app.host

import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HttpResponseTest {
    @Test fun paymentPageUsesUtf8ByteLength() {
        val output = ByteArrayOutputStream()
        val page = "<h1>दुकान · ₹1,500</h1>"
        sendResponse(output, 200, "text/html; charset=utf-8", page)
        val (headers, body) = output.toString("UTF-8").split("\r\n\r\n", limit = 2)
        assertTrue(headers.startsWith("HTTP/1.1 200 OK\r\n"))
        assertTrue("Content-Length: ${page.toByteArray(Charsets.UTF_8).size}" in headers.lines())
        assertTrue("Cache-Control: no-store" in headers.lines())
        assertEquals(page, body)
    }
}
