package dev.lumensight.mobile

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/** Restricts callers to application data and acknowledges writes only after a synced atomic replacement. */
internal class DurableStorage(root: File) {
    private val maxFileBytes = 32 * 1024 * 1024
    private val root = root.canonicalFile.apply { check(isDirectory || mkdirs()) }
    fun resolve(path: String): File {
        val requested = File(path)
        val resolved = (if (requested.isAbsolute) requested else File(root, path)).canonicalFile
        require(resolved.path.startsWith(root.path + File.separator)) { "Path is outside durable storage." }
        return resolved
    }
    fun read(path: String): ByteArray? = resolve(path).let {
        if (!it.exists()) null else { require(it.length() <= maxFileBytes); it.readBytes() }
    }
    fun sealedDigest(path: String): String? {
        val file = resolve(path)
        if (!file.exists()) return null
        val digest = MessageDigest.getInstance("SHA-256")
        val block = ByteArray(64 * 1024)
        var total = 0
        file.inputStream().use { input ->
            while (true) {
                val size = input.read(block)
                if (size < 0) break
                total += size
                require(total <= maxFileBytes)
                digest.update(block, 0, size)
            }
        }
        if (total == 0) return null
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
    fun write(path: String, data: ByteArray) {
        require(data.size <= maxFileBytes)
        val target = resolve(path)
        val parent = requireNotNull(target.parentFile)
        check(parent.isDirectory || parent.mkdirs())
        val temporary = File.createTempFile(".lumen-", ".tmp", parent)
        try {
            FileOutputStream(temporary).use { it.write(data); it.fd.sync() }
            Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally { temporary.delete() }
    }
    fun delete(path: String) { val target = resolve(path); if (target.exists()) check(target.delete()) }
    fun rename(path: String, destination: String) {
        val target = resolve(destination)
        val parent = requireNotNull(target.parentFile)
        check(parent.isDirectory || parent.mkdirs())
        Files.move(resolve(path).toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    }
    fun mkdir(path: String) { val target = resolve(path); check(target.isDirectory || target.mkdirs()) }
    fun list(path: String): List<String> = resolve(path).listFiles()?.map { it.relativeTo(root).invariantSeparatorsPath } ?: emptyList()
}
