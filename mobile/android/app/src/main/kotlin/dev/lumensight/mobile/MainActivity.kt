package dev.lumensight.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.ar.core.ArCoreApk
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class MainActivity : FlutterFragmentActivity() {
    private lateinit var capturePlugin: CapturePlugin
    private val documents = PhoneActions(this)

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger
        documents.register(messenger)
        val crypto = DeviceCrypto(this)
        capturePlugin = CapturePlugin(this, messenger)
        SecureCredentialPlugin(this, crypto, messenger)
        CaptureCryptoPlugin(crypto, messenger)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (::capturePlugin.isInitialized) {
            capturePlugin.onRequestPermissionsResult(requestCode, grantResults)
        }
    }

    override fun onResume() {
        super.onResume()
        if (::capturePlugin.isInitialized) capturePlugin.onHostResume()
    }

    override fun onPause() {
        if (::capturePlugin.isInitialized) capturePlugin.onHostPause()
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::capturePlugin.isInitialized) capturePlugin.onDisplayGeometryChanged()
    }

    override fun onDestroy() {
        if (::capturePlugin.isInitialized) capturePlugin.dispose()
        super.onDestroy()
    }
}

private class CapturePlugin(
    private val activity: MainActivity,
    messenger: io.flutter.plugin.common.BinaryMessenger
) : MethodChannel.MethodCallHandler, EventChannel.StreamHandler {
    companion object {
        private const val CAMERA_PERMISSION_REQUEST = 7104
        private const val FRAME_INTERVAL_NS = 200_000_000L
    }

    private data class PendingArInstall(
        val captureId: String,
        val result: MethodChannel.Result
    )

    private val methodChannel = MethodChannel(messenger, "dev.lumensight/capture")
    private val eventChannel = EventChannel(messenger, "dev.lumensight/capture_events")
    private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var eventSink: EventChannel.EventSink? = null
    private var permissionResult: MethodChannel.Result? = null
    private var cameraProvider: ProcessCameraProvider? = null
    private var arCoreEngine: ArCoreCaptureEngine? = null
    @Volatile
    private var captureId: String? = null
    private var sequence: Long = 0
    private var lastFrameTimestampNs: Long = Long.MIN_VALUE
    private var stoppingArCore = false
    private var arCoreInstallVerified = false
    private var cachedArCoreSupport: ArCoreSupport? = null
    private var pendingArInstall: PendingArInstall? = null

    init {
        methodChannel.setMethodCallHandler(this)
        eventChannel.setStreamHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "capabilities" -> result.success(capabilities())
            "durableStoragePath" -> {
                val directory = File(activity.filesDir, "lumensight")
                if (!directory.exists()) directory.mkdirs()
                result.success(directory.absolutePath)
            }
            "requestCameraPermission" -> requestPermission(result)
            "startPass" -> startPass(call, result)
            "stopPass" -> {
                stopCamera("stopped")
                result.success(null)
            }
            "cancelPass" -> {
                stopCamera("cancelled")
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    private fun capabilities(): Map<String, Any?> {
        val cameraAvailable = activity.packageManager.hasSystemFeature(
            PackageManager.FEATURE_CAMERA_ANY
        )
        val arCore = if (cameraAvailable) {
            if (captureId != null) {
                cachedArCoreSupport
                    ?: ArCoreCaptureEngine.probe(activity, arCoreInstallVerified)
            } else {
                ArCoreCaptureEngine.probe(activity, arCoreInstallVerified)
            }
        } else {
            null
        }
        return mapOf(
            "platform" to "android",
            "camera_available" to cameraAvailable,
            "pose_tracking_available" to (arCore?.poseTrackingAvailable ?: false),
            "depth_mode" to when {
                !cameraAvailable -> "unavailable"
                arCore?.metricDepthAvailable == true -> "metric"
                else -> "estimated"
            },
            "arcore_installed" to (arCore?.installed ?: false),
            "arcore_depth_support_known" to (arCore?.depthSupportKnown ?: true),
            "reason" to if (!cameraAvailable) {
                "No physical camera is available."
            } else {
                arCore?.detail ?: "CameraX RGB capture is available."
            }
        )
    }

    private fun requestPermission(result: MethodChannel.Result) {
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            result.success(true)
            return
        }
        if (permissionResult != null) {
            result.error("permission_pending", "A camera permission request is already open.", null)
            return
        }
        permissionResult = result
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.CAMERA),
            CAMERA_PERMISSION_REQUEST
        )
    }

    fun onRequestPermissionsResult(requestCode: Int, grantResults: IntArray) {
        if (requestCode != CAMERA_PERMISSION_REQUEST) return
        permissionResult?.success(
            grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        )
        permissionResult = null
    }

    private fun startPass(call: MethodCall, result: MethodChannel.Result) {
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            result.error("permission_denied", "Camera permission has not been granted.", null)
            return
        }
        if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            result.error("camera_unavailable", "No physical camera is available.", null)
            return
        }
        if (captureId != null) {
            result.error("already_capturing", "A mapping pass is already active.", null)
            return
        }
        if (stoppingArCore) {
            result.error(
                "camera_stopping",
                "The previous ARCore session is still releasing the camera. Try again.",
                null
            )
            return
        }
        val requestedCaptureId = call.argument<String>("capture_id")
        val firstSequence = call.argument<Number>("first_sequence")?.toLong()
        if (requestedCaptureId.isNullOrBlank() || firstSequence == null) {
            result.error("invalid_capture", "Capture ID and first sequence are required.", null)
            return
        }
        captureId = requestedCaptureId
        sequence = firstSequence
        lastFrameTimestampNs = Long.MIN_VALUE
        startPreferredCapture(
            requestedCaptureId,
            result,
            userRequestedInstall = true
        )
    }

    private fun startPreferredCapture(
        requestedCaptureId: String,
        result: MethodChannel.Result,
        userRequestedInstall: Boolean
    ) {
        val availability = ArCoreApk.getInstance().checkAvailability(activity)
        if (!availability.isSupported) {
            val support = ArCoreCaptureEngine.probe(
                activity,
                installVerified = false
            )
            cachedArCoreSupport = support
            startCameraX(
                requestedCaptureId,
                result,
                "${support.detail} CameraX is capturing RGB at up to 5 fps."
            )
            return
        }

        try {
            when (
                ArCoreApk.getInstance().requestInstall(
                    activity,
                    userRequestedInstall
                )
            ) {
                ArCoreApk.InstallStatus.INSTALL_REQUESTED -> {
                    arCoreInstallVerified = false
                    pendingArInstall = PendingArInstall(requestedCaptureId, result)
                    emitStatus(
                        "preparing",
                        "Install or update Google Play Services for AR to enable metric " +
                            "mapping. Capture will continue when LumenSight resumes."
                    )
                }
                ArCoreApk.InstallStatus.INSTALLED -> {
                    pendingArInstall = null
                    arCoreInstallVerified = true
                    val support = ArCoreCaptureEngine.probe(
                        activity,
                        installVerified = true
                    )
                    cachedArCoreSupport = support
                    when (preferredCaptureBackend(support)) {
                        AndroidCaptureBackend.ARCORE ->
                            startArCore(requestedCaptureId, result)
                        AndroidCaptureBackend.CAMERAX ->
                            startCameraX(
                                requestedCaptureId,
                                result,
                                "${support.detail} CameraX is capturing RGB at up to 5 fps."
                            )
                    }
                }
            }
        } catch (error: Exception) {
            arCoreInstallVerified = false
            val detail = error.message?.takeIf(String::isNotBlank)
                ?: error.javaClass.simpleName
            val support = ArCoreSupport(
                installed = false,
                poseTrackingAvailable = false,
                metricDepthAvailable = false,
                depthSupportKnown = true,
                detail = "ARCore setup was unavailable ($detail); CameraX RGB capture " +
                    "will be used."
            )
            cachedArCoreSupport = support
            pendingArInstall = null
            startCameraX(
                requestedCaptureId,
                result,
                "${support.detail} Capturing at up to 5 fps."
            )
        }
    }

    private fun startArCore(
        requestedCaptureId: String,
        result: MethodChannel.Result
    ) {
        var ready = false
        lateinit var engine: ArCoreCaptureEngine
        engine = ArCoreCaptureEngine(
            activity = activity,
            onReady = { metricDepthAvailable ->
                activity.runOnUiThread {
                    if (captureId != requestedCaptureId || arCoreEngine !== engine) return@runOnUiThread
                    ready = true
                    emitStatus(
                        "capturing",
                        if (metricDepthAvailable) {
                            "ARCore mapping is starting with real pose, intrinsics, and metric depth."
                        } else {
                            "ARCore mapping is starting with real pose, intrinsics, and RGB; " +
                                "monocular depth will run at the edge."
                        }
                    )
                    result.success(null)
                }
            },
            onFrame = { frame ->
                activity.runOnUiThread {
                    if (captureId == requestedCaptureId && arCoreEngine === engine) {
                        emitArCoreFrame(requestedCaptureId, frame)
                    }
                }
            },
            onStatus = { state, detail ->
                activity.runOnUiThread {
                    if (captureId == requestedCaptureId && arCoreEngine === engine) {
                        emitStatus(state, detail)
                    }
                }
            },
            onFailure = { detail ->
                activity.runOnUiThread {
                    if (captureId != requestedCaptureId || arCoreEngine !== engine) {
                        return@runOnUiThread
                    }
                    arCoreEngine = null
                    emitStatus(
                        "degraded",
                        "$detail Falling back to honest CameraX RGB capture."
                    )
                    startCameraX(
                        requestedCaptureId,
                        if (ready) null else result,
                        "CameraX RGB fallback is capturing at up to 5 fps."
                    )
                }
            },
            onClosed = {
                activity.runOnUiThread {
                    if (arCoreEngine === engine) arCoreEngine = null
                    stoppingArCore = false
                }
            }
        )
        arCoreEngine = engine
        try {
            engine.start()
        } catch (error: Exception) {
            arCoreEngine = null
            startCameraX(
                requestedCaptureId,
                result,
                "ARCore could not start; CameraX RGB fallback is capturing at up to 5 fps."
            )
        }
    }

    private fun startCameraX(
        requestedCaptureId: String,
        result: MethodChannel.Result?,
        readyDetail: String
    ) {
        val providerFuture = ProcessCameraProvider.getInstance(activity)
        providerFuture.addListener({
            if (captureId != requestedCaptureId) {
                result?.error("capture_cancelled", "The mapping pass was cancelled.", null)
                return@addListener
            }
            try {
                val provider = providerFuture.get()
                val analysis = ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                    .build()
                analysis.setAnalyzer(analysisExecutor) { image -> analyze(image) }
                provider.unbindAll()
                provider.bindToLifecycle(
                    activity,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    analysis
                )
                cameraProvider = provider
                emitStatus("capturing", readyDetail)
                result?.success(null)
            } catch (error: Exception) {
                captureId = null
                if (result != null) {
                    result.error(
                        "camera_start_failed",
                        error.message ?: "CameraX could not start.",
                        null
                    )
                } else {
                    emitStatus(
                        "offline",
                        error.message ?: "CameraX fallback could not start."
                    )
                }
            }
        }, ContextCompat.getMainExecutor(activity))
    }

    private fun analyze(image: ImageProxy) {
        try {
            val id = captureId ?: return
            val timestamp = image.imageInfo.timestamp
            if (lastFrameTimestampNs != Long.MIN_VALUE &&
                timestamp - lastFrameTimestampNs < FRAME_INTERVAL_NS
            ) {
                return
            }
            val jpeg = YuvJpegEncoder.encode(image) ?: run {
                emitStatus("degraded", "This camera returned an unsupported pixel format.")
                return
            }
            lastFrameTimestampNs = timestamp
            val frameSequence = sequence++
            val event = mapOf(
                "type" to "frame",
                "capture_id" to id,
                "frame_id" to UUID.randomUUID().toString(),
                "sequence" to frameSequence,
                "timestamp_ns" to timestamp,
                "rgb_bytes" to jpeg,
                "metadata" to mapOf(
                    "width" to image.width,
                    "height" to image.height,
                    "rgb_format" to "jpeg",
                    "metric_depth" to false,
                    "depth_format" to "none",
                    "pose_confidence" to 0.0,
                    "rotation_degrees" to image.imageInfo.rotationDegrees,
                    "source" to "android_camerax"
                )
            )
            activity.runOnUiThread { eventSink?.success(event) }
        } catch (error: Exception) {
            emitStatus("degraded", error.message ?: "A camera frame could not be encoded.")
        } finally {
            image.close()
        }
    }

    private fun emitArCoreFrame(
        requestedCaptureId: String,
        frame: ArCoreCapturedFrame
    ) {
        val event = linkedMapOf<String, Any?>(
            "type" to "frame",
            "capture_id" to requestedCaptureId,
            "frame_id" to UUID.randomUUID().toString(),
            "sequence" to sequence++,
            "timestamp_ns" to frame.timestampNanoseconds,
            "rgb_bytes" to frame.rgbBytes,
            "metadata" to frame.metadata
        )
        frame.depthBytes?.let { event["depth_bytes"] = it }
        eventSink?.success(event)
    }

    private fun stopCamera(state: String) {
        pendingArInstall?.result?.error(
            "capture_cancelled",
            "The mapping pass was cancelled while ARCore setup was open.",
            null
        )
        pendingArInstall = null
        cameraProvider?.unbindAll()
        cameraProvider = null
        if (arCoreEngine != null) {
            stoppingArCore = true
            arCoreEngine?.stop()
        }
        captureId = null
        emitStatus(state, null)
    }

    private fun emitStatus(state: String, detail: String?) {
        activity.runOnUiThread {
            eventSink?.success(
                mapOf("type" to "status", "state" to state, "detail" to detail)
            )
        }
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    fun onHostResume() {
        arCoreEngine?.onHostResume()
        val pending = pendingArInstall ?: return
        if (captureId != pending.captureId) {
            pendingArInstall = null
            pending.result.error(
                "capture_cancelled",
                "The mapping pass was cancelled while ARCore setup was open.",
                null
            )
            return
        }
        startPreferredCapture(
            pending.captureId,
            pending.result,
            userRequestedInstall = false
        )
    }

    fun onHostPause() {
        arCoreEngine?.onHostPause()
    }

    fun onDisplayGeometryChanged() {
        arCoreEngine?.onDisplayGeometryChanged()
    }

    fun dispose() {
        stopCamera("stopped")
        analysisExecutor.shutdown()
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
    }
}

private class DeviceCrypto(context: Context) {
    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "lumensight.mobile.capture.v1"
        private const val NONCE_BYTES = 12
    }

    private val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun key(): SecretKey {
        val existing = keyStore.getKey(ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    fun encrypt(input: ByteArray, associatedData: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(associatedData)
        return cipher.iv + cipher.doFinal(input)
    }

    fun decrypt(input: ByteArray, associatedData: ByteArray): ByteArray {
        require(input.size >= NONCE_BYTES + 16) { "Encrypted capture chunk is truncated." }
        val nonce = input.copyOfRange(0, NONCE_BYTES)
        val ciphertext = input.copyOfRange(NONCE_BYTES, input.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, nonce))
        cipher.updateAAD(associatedData)
        return cipher.doFinal(ciphertext)
    }
}

private class SecureCredentialPlugin(
    context: Context,
    private val crypto: DeviceCrypto,
    messenger: io.flutter.plugin.common.BinaryMessenger
) : MethodChannel.MethodCallHandler {
    private val preferences =
        context.getSharedPreferences("lumensight.secure.credentials", Context.MODE_PRIVATE)

    init {
        MethodChannel(messenger, "dev.lumensight/secure_credentials")
            .setMethodCallHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        try {
            when (call.method) {
                "read" -> {
                    val key = credentialKey(call)
                    val encoded = preferences.getString(key, null)
                    if (encoded == null) {
                        result.success(null)
                    } else {
                        val clear = crypto.decrypt(
                            Base64.decode(encoded, Base64.NO_WRAP),
                            key.toByteArray(Charsets.UTF_8)
                        )
                        result.success(clear.toString(Charsets.UTF_8))
                    }
                }
                "write" -> {
                    val key = credentialKey(call)
                    val value = call.argument<String>("value")
                        ?: throw IllegalArgumentException("Credential value is required.")
                    val sealed = crypto.encrypt(
                        value.toByteArray(Charsets.UTF_8),
                        key.toByteArray(Charsets.UTF_8)
                    )
                    preferences.edit()
                        .putString(key, Base64.encodeToString(sealed, Base64.NO_WRAP))
                        .apply()
                    result.success(null)
                }
                "delete" -> {
                    preferences.edit().remove(credentialKey(call)).apply()
                    result.success(null)
                }
                "clear" -> {
                    preferences.edit().clear().apply()
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        } catch (error: Exception) {
            result.error("secure_store_failed", error.message, null)
        }
    }

    private fun credentialKey(call: MethodCall): String {
        val key = call.argument<String>("key")
            ?: throw IllegalArgumentException("Credential key is required.")
        require(key.matches(Regex("[a-z0-9_]{1,80}"))) { "Credential key is invalid." }
        return key
    }
}

private class CaptureCryptoPlugin(
    private val crypto: DeviceCrypto,
    messenger: io.flutter.plugin.common.BinaryMessenger
) : MethodChannel.MethodCallHandler {
    init {
        MethodChannel(messenger, "dev.lumensight/capture_crypto")
            .setMethodCallHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        try {
            val input = call.argument<ByteArray>("input")
                ?: throw IllegalArgumentException("Crypto input is required.")
            val associatedData = call.argument<ByteArray>("associated_data")
                ?: throw IllegalArgumentException("Associated data is required.")
            when (call.method) {
                "encrypt" -> result.success(crypto.encrypt(input, associatedData))
                "decrypt" -> result.success(crypto.decrypt(input, associatedData))
                else -> result.notImplemented()
            }
        } catch (error: Exception) {
            result.error("capture_crypto_failed", error.message, null)
        }
    }
}
