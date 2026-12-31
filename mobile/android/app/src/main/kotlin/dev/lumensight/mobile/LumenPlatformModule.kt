package dev.lumensight.mobile

import android.content.Context
import android.util.Base64
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.SynchronousQueue
import org.json.JSONArray
import org.json.JSONObject

/** Codegen TurboModule. Camera ownership stays on the activity; storage/crypto never block UI. */
class LumenPlatformModule(private val context: ReactApplicationContext) : NativeLumenPlatformSpec(context) {
    companion object { const val NAME = "LumenPlatform" }
    private val crypto by lazy { DeviceCrypto(context) }
    private val preferences by lazy { context.getSharedPreferences("lumensight.secure.credentials", Context.MODE_PRIVATE) }
    private val storage by lazy { DurableStorage(File(context.filesDir, "lumensight")) }
    private val worker = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(32))
    private val http = BoundedHttp()
    private val updates = AndroidUpdates(context)
    private val networkWorker = ThreadPoolExecutor(4, 4, 0L, TimeUnit.MILLISECONDS, SynchronousQueue())
    private var capture: CapturePlugin? = null
    override fun getName() = NAME

    override fun invoke(operation: String, argumentsJson: String, promise: Promise) {
        val result = object : PlatformResult {
            override fun success(value: Any?) { promise.resolve(JSONArray().put(jsonValue(value)).toString().let { it.substring(1, it.length - 1) }) }
            override fun error(code: String, message: String?, details: Any?) { promise.reject(code, message) }
            override fun notImplemented() { promise.reject("unsupported_operation", "Unsupported platform operation.") }
        }
        val args = try { require(argumentsJson.length <= 48 * 1024 * 1024); JSONObject(argumentsJson) } catch (_: Exception) {
            promise.reject("invalid_arguments", "Platform arguments must be a JSON object."); return
        }
        if (operation.startsWith("update.")) {
            updates.invoke(operation, args, result)
            return
        }
        if (operation.startsWith("capture.")) {
            UiThreadUtil.runOnUiThread {
                try {
                    val activity = context.currentActivity as? MainActivity
                        ?: error("Capture requires an active application window.")
                    val plugin = activity.capturePlugin ?: CapturePlugin(activity) { value ->
                        if (context.hasActiveReactInstance()) emitOnCaptureEvent(jsonValue(value).toString())
                    }.also { activity.capturePlugin = it; capture = it }
                    plugin.invoke(PlatformCall(operation.removePrefix("capture."), args), result)
                } catch (_: Exception) {
                    result.error("capture_failed", "The capture operation could not complete.", null)
                }
            }
            return
        }
        val reservation = try {
            if (operation == "http.cancel") {
                // Do not queue behind the requests that need to be cancelled.
                http.cancel(args.get("request_id") as String)
                result.success(null)
                return
            }
            if (operation == "http.request" && args.has("request_id"))
                http.reserve(args.get("request_id") as String)
            else null
        } catch (_: Exception) {
            result.error("invalid_request_id", "Invalid or duplicate HTTPS request handle.", null)
            return
        }
        try {
            (if (operation == "http.request") networkWorker else worker).execute {
                try { result.success(execute(operation, args, reservation)) }
                catch (_: Exception) { result.error("platform_failed", "The secure platform operation failed.", null) }
                finally { reservation?.close() }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            reservation?.close()
            result.error("platform_busy", "The native operation queue is full or closed.", null)
        }
    }

    private fun bytes(args: JSONObject, key: String) = Base64.decode(args.getString(key), Base64.NO_WRAP)
    private fun credentialKey(args: JSONObject): String = args.getString("key").also {
        require(it.matches(Regex("[a-z0-9_]{1,80}"))) { "Invalid credential key." }
    }
    private fun execute(operation: String, args: JSONObject, reservation: BoundedHttp.Reservation?): Any? = when (operation) {
        "http.request" -> {
            val headers = args.getJSONObject("headers")
            http.request(args.getString("url"), args.getString("method"),
                headers.keys().asSequence().associateWith { headers.getString(it) },
                if (args.isNull("body")) null else bytes(args, "body"),
                args.getLong("timeout_ms"), args.getInt("maximum_response_bytes"), reservation)
        }
        "credentials.read" -> {
            val key = credentialKey(args)
            preferences.getString(key, null)?.let {
                crypto.decrypt(Base64.decode(it, Base64.NO_WRAP), key.toByteArray()).toString(Charsets.UTF_8)
            }
        }
        "credentials.write" -> {
            val key = credentialKey(args)
            val sealed = crypto.encrypt(args.getString("value").toByteArray(), key.toByteArray())
            check(preferences.edit().putString(key, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit())
            null
        }
        "credentials.delete" -> { check(preferences.edit().remove(credentialKey(args)).commit()); null }
        "credentials.clear" -> { check(preferences.edit().clear().commit()); null }
        "crypto.encrypt" -> crypto.encrypt(bytes(args, "input"), bytes(args, "associated_data"))
        "crypto.decrypt" -> crypto.decrypt(bytes(args, "input"), bytes(args, "associated_data"))
        "crypto.randomBytes" -> ByteArray(args.getInt("length").also { require(it in 1..1048576) }).also { SecureRandom().nextBytes(it) }
        "crypto.sha256" -> MessageDigest.getInstance("SHA-256").digest(bytes(args, "input")).joinToString("") { "%02x".format(it) }
        "crypto.generateEd25519" -> PairingCrypto.generate()
        "crypto.signEd25519" -> PairingCrypto.sign(bytes(args, "private_key"), bytes(args, "input"))
        "filesystem.exists" -> storage.resolve(args.getString("path")).exists()
        "filesystem.read" -> storage.read(args.getString("path"))
        "filesystem.sealedDigest" -> storage.sealedDigest(args.getString("path"))
        "filesystem.write" -> { storage.write(args.getString("path"), bytes(args, "data")); null }
        "filesystem.delete" -> { storage.delete(args.getString("path")); null }
        "filesystem.rename" -> { storage.rename(args.getString("path"), args.getString("destination")); null }
        "filesystem.mkdir" -> { storage.mkdir(args.getString("path")); null }
        "filesystem.list" -> storage.list(args.getString("path"))
        else -> error("Unsupported platform operation.")
    }

    override fun invalidate() {
        UiThreadUtil.runOnUiThread {
            capture?.dispose()
            (context.currentActivity as? MainActivity)?.let { if (it.capturePlugin === capture) it.capturePlugin = null }
            capture = null
        }
        updates.cancel()
        http.close()
        networkWorker.shutdown()
        worker.shutdown()
        super.invalidate()
    }
}

private fun jsonValue(value: Any?): Any = when (value) {
    null -> JSONObject.NULL
    is ByteArray -> Base64.encodeToString(value, Base64.NO_WRAP)
    is Map<*, *> -> JSONObject().apply { value.forEach { (key, item) -> put(key.toString(), jsonValue(item)) } }
    is Iterable<*> -> JSONArray().apply { value.forEach { put(jsonValue(it)) } }
    // JSON strings need quotes even when they are the top-level result.
    is String -> value
    else -> value
}
