package dev.lumensight.mobile

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DurableStorageTest {
    @get:Rule val temporary = TemporaryFolder()
    @Test fun preservesEncryptedBytesAcrossAtomicReplacementAndRename() {
        val root = temporary.newFolder("storage")
        val storage = DurableStorage(root)
        val bytes = byteArrayOf(0, -1, 9, 20)
        storage.write("capture-spool/chunk.enc", bytes)
        assertArrayEquals(bytes, storage.read("capture-spool/chunk.enc"))
        storage.write("capture-spool/chunk.enc", byteArrayOf(7))
        storage.rename("capture-spool/chunk.enc", "capture-spool/next.enc")
        assertNull(storage.read("capture-spool/chunk.enc"))
        assertArrayEquals(byteArrayOf(7), storage.read("capture-spool/next.enc"))
        assertEquals(listOf("capture-spool/next.enc"), storage.list("capture-spool"))
        storage.delete("capture-spool/next.enc")
        storage.delete("capture-spool/next.enc")
        assertTrue(storage.list("capture-spool").isEmpty())
    }
    @Test fun sealedDigestCoversPartialBlocksAndRejectsMissingEmptyOversizedOrEscapedFiles() {
        val storage = DurableStorage(temporary.newFolder("storage"))
        val path = "capture-spool/chunk.sealed"
        assertNull(storage.sealedDigest(path))
        storage.write(path, byteArrayOf())
        assertNull(storage.sealedDigest(path))
        for (size in listOf(1, 65536, 2 * 65536 + 9)) {
            val bytes = ByteArray(size) { it.toByte() }
            storage.write(path, bytes)
            val expected = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            assertEquals(expected.joinToString("") { "%02x".format(it) }, storage.sealedDigest(path))
            assertArrayEquals(bytes, storage.read(path))
        }
        java.io.RandomAccessFile(storage.resolve(path), "rw").use { it.setLength(32L * 1024 * 1024 + 1) }
        assertThrows(IllegalArgumentException::class.java) { storage.sealedDigest(path) }
        assertThrows(IllegalArgumentException::class.java) { storage.sealedDigest("../outside") }
    }
    @Test fun rejectsTraversalRootMutationAndAbsoluteSibling() {
        val root = temporary.newFolder("storage")
        val storage = DurableStorage(root)
        for (path in listOf("../outside", ".", root.absolutePath, root.absolutePath + "-other/file")) {
            assertThrows(IllegalArgumentException::class.java) { storage.write(path, byteArrayOf(1)) }
        }
        assertFalse(java.io.File(temporary.root, "outside").exists())
    }
    @Test fun failedReplacementPreservesExistingDataAndCleansTemporaryFile() {
        val storage = DurableStorage(temporary.newFolder("storage"))
        storage.mkdir("capture-spool/existing")
        storage.write("capture-spool/existing/keep", byteArrayOf(4))
        assertThrows(Exception::class.java) { storage.write("capture-spool/existing", byteArrayOf(2)) }
        assertArrayEquals(byteArrayOf(4), storage.read("capture-spool/existing/keep"))
        assertEquals(listOf("capture-spool/existing"), storage.list("capture-spool"))
    }
}
