package dev.lumensight.mobile

import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request

internal fun ByteArray.hexDigest(): String = joinToString("") { "%02x".format(it) }

internal data class ApkIdentity(val name: String, val version: String, val code: Long, val signer: String, val format: Int)

internal data class ApkOffer(val version: String, val code: Long, val size: Long, val digest: String) {
    init {
        require(version.length <= 80 && version.matches(
            Regex("""(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-nightly\.\d{12}\.[1-9]\d*)?""")
        ))
        require(code in 1..2_100_000_000L && size in 1..512L * 1024 * 1024)
        require(digest.matches(Regex("[a-f0-9]{64}")))
    }

    val fileName get() = if (version.contains("-nightly.")) "nightly.apk" else "stable.apk"
    val url get() = "https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v$version/LumenSight-Mobile-$version-android.apk".toHttpUrl()

    fun validate(installed: ApkIdentity, candidate: ApkIdentity, publisher: String) {
        require(publisher.matches(Regex("[a-f0-9]{64}")) && installed.signer == publisher)
        require(installed.name == "dev.lumensight.mobile" && installed.code < code && installed.version != version)
        require(installed.format > 0 && candidate == ApkIdentity(installed.name, version, code, publisher, installed.format))
    }
}

/** One explicit transfer. Keep HTTPS on every hop and stream only the fixed release asset. */
internal class ApkTransfer {
    @Volatile var cancelled = false
        private set
    @Volatile private var call: Call? = null

    fun cancel() {
        cancelled = true
        call?.cancel()
    }

    fun checkActive() = check(!cancelled)

    fun cached(offer: ApkOffer, file: File): Boolean {
        if (!file.isFile || file.length() != offer.size) return false
        return try {
            file.inputStream().use { copyVerified(offer, it, null) }
            true
        } catch (_: IllegalArgumentException) { false }
    }

    fun download(offer: ApkOffer, temporary: File) {
        val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS).callTimeout(15, TimeUnit.MINUTES).build()
        var url = offer.url
        repeat(4) {
            val request = Request.Builder().url(url).header("User-Agent", "LumenSight-Updates")
                .header("Accept-Encoding", "identity").build()
            val active = client.newCall(request)
            call = active
            checkActive()
            active.execute().use { response ->
                if (response.isRedirect) {
                    url = redirect(url, requireNotNull(response.header("Location")))
                } else {
                    require(response.code == 200)
                    val body = requireNotNull(response.body)
                    require(body.contentLength() == -1L || body.contentLength() == offer.size)
                    temporary.outputStream().use {
                        copyVerified(offer, body.byteStream(), it)
                        it.fd.sync()
                    }
                    return
                }
            }
        }
        error("Too many release redirects")
    }

    fun redirect(from: HttpUrl, location: String): HttpUrl {
        val next = requireNotNull(from.resolve(location))
        require(next.isHttps && next.port == 443 && next.username.isEmpty() && next.password.isEmpty())
        require(next.host in setOf("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"))
        return next
    }

    fun copyVerified(offer: ApkOffer, input: InputStream, output: OutputStream?) {
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        var bytes = 0L
        while (true) {
            checkActive()
            val length = input.read(buffer)
            if (length < 0) break
            bytes += length
            require(bytes <= offer.size)
            hash.update(buffer, 0, length)
            output?.write(buffer, 0, length)
        }
        checkActive()
        require(bytes == offer.size && hash.digest().hexDigest() == offer.digest)
    }
}
