package dev.lumensight.mobile

import java.io.InterruptedIOException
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
