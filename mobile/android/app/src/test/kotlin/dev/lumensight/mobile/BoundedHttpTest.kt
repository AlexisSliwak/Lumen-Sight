package dev.lumensight.mobile

import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Before
import org.junit.After
import org.junit.Rule
import org.junit.Test

class BoundedHttpTest {
    @get:Rule val server = MockWebServer()
    private lateinit var transport: BoundedHttp
    @Before fun configureTls() {
        val certificate = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        server.useHttps(serverTls.sslSocketFactory(), false)
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        transport = BoundedHttp(OkHttpClient.Builder().sslSocketFactory(clientTls.sslSocketFactory(), clientTls.trustManager).build())
    }
    private fun url(path: String) = server.url(path).newBuilder().host("localhost").build().toString()
    @After fun close() { transport.close() }
    @Test fun returnsBinaryResponseWithoutFollowingCredentialRedirect() {
        server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", url("/other")).setBody("redirect"))
        val response = transport.request(url("/start"), "GET", mapOf("Authorization" to "Bearer test"), null, 30000, 100)
        assertEquals(302, response["status"])
        assertArrayEquals("redirect".toByteArray(), response["body"] as ByteArray)
        assertEquals(1, server.requestCount)
    }
    @Test fun deadlineCoversBodyAfterHeaders() {
        server.enqueue(MockResponse().setBody("slow-body").setBodyDelay(2000, TimeUnit.MILLISECONDS))
        assertThrows(InterruptedIOException::class.java) { transport.request(url("/"), "GET", emptyMap(), null, 1000, 100) }
    }
    @Test fun cancellingOnePendingRequestCannotAffectAnother() {
        val pool = Executors.newSingleThreadExecutor()
        try {
            server.enqueue(MockResponse().setBody("slow-body").setBodyDelay(5, TimeUnit.SECONDS))
            server.enqueue(MockResponse().setBody("still available"))
            transport.reserve("1").use { first ->
                val pending = pool.submit<Map<String, Any>> {
                    transport.request(url("/slow"), "GET", emptyMap(), null, 30000, 100, first)
                }
                assertEquals("/slow", server.takeRequest(3, TimeUnit.SECONDS)?.path)
                assertThrows(IllegalStateException::class.java) { transport.reserve("1") }
                transport.cancel("1")
                val cause = assertThrows(ExecutionException::class.java) { pending.get(3, TimeUnit.SECONDS) }.cause
                assertTrue(cause is IOException)
            }
            transport.cancel("1")
            transport.reserve("2").use { second ->
                val result = transport.request(url("/other"), "GET", emptyMap(), null, 30000, 100, second)
                assertArrayEquals("still available".toByteArray(), result["body"] as ByteArray)
            }
            assertEquals(2, server.requestCount)
        } finally { pool.shutdownNow() }
    }
    @Test fun aCancelledReservationCannotReachTheServerOrPoisonAReplacement() {
        for (bad in listOf("", "-1", "0", "012", "invalid", "1".repeat(17))) {
            assertThrows(IllegalArgumentException::class.java) { transport.reserve(bad) }
        }
        transport.reserve("11").use { entry ->
            transport.cancel("11")
            assertThrows(IOException::class.java) {
                transport.request(url("/cancelled"), "GET", emptyMap(), null, 30000, 100, entry)
            }
        }
        assertEquals(0, server.requestCount)
        server.enqueue(MockResponse().setBody("available"))
        transport.reserve("11").use { fresh ->
            val result = transport.request(url("/fresh"), "GET", emptyMap(), null, 30000, 100, fresh)
            assertEquals(200, result["status"])
        }
        assertEquals(1, server.requestCount)
    }
    @Test fun rejectsOversizedStreamWithoutContentLength() {
        server.enqueue(MockResponse().setChunkedBody("123456789", 2))
        assertThrows(IllegalArgumentException::class.java) { transport.request(url("/"), "GET", emptyMap(), null, 30000, 4) }
    }
    @Test fun rejectsCleartextEmbeddedCredentialsAndInvalidLimits() {
        for (url in listOf("http://localhost/", "https://user:secret@localhost/", "https://localhost/#fragment")) {
            assertThrows(IllegalArgumentException::class.java) { transport.request(url, "GET", emptyMap(), null, 30000, 100) }
        }
        assertThrows(IllegalArgumentException::class.java) { transport.request("https://localhost/", "GET", emptyMap(), null, 0, 100) }
    }
}
