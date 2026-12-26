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
