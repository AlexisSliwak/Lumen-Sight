package dev.lumensight.mobile

import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import org.junit.Assert.*
import org.junit.Test

class ApkTransferTest {
    private val publisher = "a".repeat(64)
    private val installed = ApkIdentity("dev.lumensight.mobile", "0.9.0", 20, publisher, 3)
    private val bytes = ByteArray(90_000) { it.toByte() }
    private val digest = MessageDigest.getInstance("SHA-256").digest(bytes).hexDigest()
    private val nightly = "0.9.0-nightly.202612310001.11"
    private val next = ApkOffer(nightly, 21, bytes.size.toLong(), digest)
    private val candidate = installed.copy(version = nightly, code = 21)

    @Test fun identityBindsBothReleasesToOnePublisherPackageAndDataFamily() {
        next.validate(installed, candidate, publisher)
        val stable = next.copy(version = installed.version, code = 22)
        stable.validate(candidate, installed.copy(code = 22), publisher)
        for (changed in listOf(candidate.copy(format = 4), candidate.copy(signer = "b".repeat(64)),
            candidate.copy(version = "0.10.0"), candidate.copy(name = "another.app"), candidate.copy(code = 22))) {
            assertThrows(IllegalArgumentException::class.java) { next.validate(installed, changed, publisher) }
        }
        for (changed in listOf(installed.copy(code = 21), installed.copy(signer = ""),
            installed.copy(format = 0), installed.copy(name = "another.app"))) {
            assertThrows(IllegalArgumentException::class.java) { next.validate(changed, candidate, publisher) }
        }
    }

    @Test fun requiresExactSizeDigestAndAnActiveTransferBeforeCommit() {
        val task = ApkTransfer()
        val copy = ByteArrayOutputStream()
        task.copyVerified(next, bytes.inputStream(), copy)
        assertArrayEquals(bytes, copy.toByteArray())
        for (changed in listOf(bytes.copyOf(1), bytes.copyOf(bytes.size + 1), ByteArray(bytes.size))) {
            assertThrows(IllegalArgumentException::class.java) {
                task.copyVerified(next, changed.inputStream(), ByteArrayOutputStream())
            }
        }
        task.cancel()
        assertThrows(IllegalStateException::class.java) { task.copyVerified(next, bytes.inputStream(), null) }
    }

    @Test fun validatesPostponedApksBeforeShowingThemAgain() {
        val task = ApkTransfer()
        val file = File.createTempFile("postponed-", ".apk")
        try {
            assertFalse(task.cached(next, file))
            file.writeBytes(ByteArray(bytes.size))
            assertFalse(task.cached(next, file))
            file.writeBytes(bytes)
            assertTrue(task.cached(next, file))
            task.cancel()
            assertThrows(IllegalStateException::class.java) { task.cached(next, file) }
        } finally { file.delete() }
        assertFalse(ApkTransfer().cached(next, file))
    }

    @Test fun enforcesBoundedReleasesAndTrustedRedirects() {
        val task = ApkTransfer()
        assertEquals("https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v$nightly/LumenSight-Mobile-$nightly-android.apk",
            next.url.toString())
        assertEquals("nightly.apk", next.fileName)
        assertEquals("stable.apk", next.copy(version = "0.9.0").fileName)
        val asset = "https://release-assets.githubusercontent.com/file"
        assertEquals(asset, task.redirect(next.url, asset).toString())
        for (url in listOf("https://github.com.evil.invalid/", "https://example.invalid/",
            "http://github.com/", "https://github.com:444/", "https://user@github.com/")) {
            assertThrows(IllegalArgumentException::class.java) { task.redirect(next.url, url) }
        }
        for (version in listOf("0.9.0/../", "0.9.0?other", "0.9.0-nightly.1.1", "0.0.01", "")) {
            assertThrows(IllegalArgumentException::class.java) { next.copy(version = version) }
        }
        assertThrows(IllegalArgumentException::class.java) { next.copy(size = 0) }
        assertThrows(IllegalArgumentException::class.java) { next.copy(size = 512L * 1024 * 1024 + 1) }
        assertThrows(IllegalArgumentException::class.java) { next.copy(code = 2_100_000_001) }
        assertThrows(IllegalArgumentException::class.java) { next.copy(digest = "bad") }
    }
}
