package dev.lumensight.mobile

import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** HTTPS with no redirect/retry credential forwarding and a deadline covering response body reads. */
internal class BoundedHttp(baseClient: OkHttpClient = OkHttpClient()) {
    private val client = baseClient.newBuilder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).callTimeout(30, TimeUnit.SECONDS).build()
    private val calls = ConcurrentHashMap.newKeySet<Call>()
    @Volatile private var closed = false

    fun request(url: String, method: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Long, maximumBytes: Int): Map<String, Any> {
        require(timeoutMs in 1..30000 && maximumBytes in 1..(32 * 1024 * 1024))
        val parsed = url.toHttpUrl()
        require(parsed.isHttps && parsed.username.isEmpty() && parsed.password.isEmpty() && parsed.fragment == null)
        require(method in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"))
        val requestBody = when {
            method == "GET" || method == "HEAD" -> { require(body == null); null }
            body != null -> body.toRequestBody()
            method in setOf("POST", "PUT", "PATCH") -> byteArrayOf().toRequestBody()
            else -> null
        }
        val builder = Request.Builder().url(parsed).method(method, requestBody)
        headers.forEach { (key, value) -> builder.header(key, value) }
        val call = client.newCall(builder.build())
        call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS)
        check(!closed)
        calls.add(call)
        try {
            if (closed) { call.cancel(); error("HTTP transport closed.") }
            call.execute().use { response ->
                val source = response.body
                require((source?.contentLength() ?: 0) <= maximumBytes)
                val output = ByteArrayOutputStream()
                source?.byteStream()?.use { stream ->
                    val buffer = ByteArray(8192)
                    while (true) {
                        val count = stream.read(buffer)
                        if (count < 0) break
                        require(output.size() + count <= maximumBytes) { "Response exceeds size limit." }
                        output.write(buffer, 0, count)
                    }
                }
                return mapOf("status" to response.code, "body" to output.toByteArray())
            }
        } finally { calls.remove(call) }
    }
    fun close() { closed = true; calls.forEach(Call::cancel); client.connectionPool.evictAll() }
}
