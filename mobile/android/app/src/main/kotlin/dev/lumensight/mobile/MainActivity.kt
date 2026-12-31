package dev.lumensight.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.ar.core.ArCoreApk
import java.io.File
import java.security.KeyStore
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class MainActivity : com.facebook.react.ReactActivity() {
    internal var capturePlugin: CapturePlugin? = null
    override fun getMainComponentName() = "LumenSight"
    override fun createReactActivityDelegate() =
        com.facebook.react.defaults.DefaultReactActivityDelegate(this, mainComponentName)
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        capturePlugin?.onRequestPermissionsResult(requestCode, grantResults)
    }
    override fun onResume() { super.onResume(); capturePlugin?.onHostResume() }
    override fun onPause() { capturePlugin?.onHostPause(); super.onPause() }
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        capturePlugin?.onDisplayGeometryChanged()
    }
    override fun onDestroy() { capturePlugin?.dispose(); capturePlugin = null; super.onDestroy() }
}

internal interface PlatformResult {
    fun success(value: Any?)
    fun error(code: String, message: String?, details: Any?)
    fun notImplemented()
}
internal fun interface CaptureEvents { fun success(value: Any?) }
internal class PlatformCall(val method: String, private val arguments: org.json.JSONObject) {
    fun string(name: String): String? = arguments.opt(name) as? String
    fun integer(name: String): Long? {
        val number = arguments.opt(name) as? Number ?: return null
        val value = number.toDouble()
        if (!value.isFinite() || value % 1.0 != 0.0 || value < 0 || value > 9007199254740991.0) return null
        return number.toLong()
    }
}

internal class CapturePlugin(
    private val activity: MainActivity,
    private val eventSink: CaptureEvents
) {
    companion object {
        private const val CAMERA_PERMISSION_REQUEST = 7104
    }

    private data class PendingArInstall(
        val captureId: String,
        val result: PlatformResult
    )

    private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var permissionResult: PlatformResult? = null
    private var cameraProvider: ProcessCameraProvider? = null
    private var arCoreEngine: ArCoreCaptureEngine? = null
    @Volatile
    private var captureId: String? = null
    private val frameSequence = CaptureFrameSequence()
    private val frameDelivery = CaptureFrameDelivery()
    private var stoppingArCore = false
    private var arCoreInstallVerified = false
    private var cachedArCoreSupport: ArCoreSupport? = null
    private var pendingArInstall: PendingArInstall? = null
    private var pendingArStart: CaptureStartCompletion? = null

    val busyForUpdate: Boolean
        get() = captureId != null || stoppingArCore || pendingArInstall != null || pendingArStart != null || permissionResult != null

    fun invoke(call: PlatformCall, result: PlatformResult) {
        when (call.method) {
            "acknowledgeFrame" -> {
                val id = call.string("capture_id")
                val frame = call.string("frame_id")
                if (id != null && frame != null) frameDelivery.release(id, frame)
                result.success(null)
            }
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
                arCore?.depthSupportKnown == false -> "checking"
                arCore?.poseTrackingAvailable == true -> "pose_only"
                else -> "unavailable"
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

    private fun requestPermission(result: PlatformResult) {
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

    private fun startPass(call: PlatformCall, result: PlatformResult) {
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
        val requestedCaptureId = call.string("capture_id")
        val firstSequence = call.integer("first_sequence")
        if (requestedCaptureId.isNullOrBlank() || firstSequence == null || firstSequence < 0 || firstSequence > 9007199254740991L) {
            result.error("invalid_capture", "Capture ID and first sequence are required.", null)
            return
        }
        captureId = requestedCaptureId
        frameSequence.start(requestedCaptureId, firstSequence)
        frameDelivery.start(requestedCaptureId)
        startPreferredCapture(
            requestedCaptureId,
            result,
            userRequestedInstall = true
        )
    }

    private fun startPreferredCapture(
        requestedCaptureId: String,
        result: PlatformResult,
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
                            "mapping. After setup, return to LumenSight and start a new pass."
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
        result: PlatformResult
    ) {
        val completion = CaptureStartCompletion(
            onSuccess = { result.success(null) },
            onFailure = { code, detail -> result.error(code, detail, null) }
        )
        pendingArStart = completion
        val startResult = object : PlatformResult {
            override fun success(value: Any?) {
                completion.succeed()
                if (pendingArStart === completion) pendingArStart = null
            }
            override fun error(code: String, message: String?, details: Any?) {
                completion.fail(code, message ?: "Camera startup failed.")
                if (pendingArStart === completion) pendingArStart = null
            }
            override fun notImplemented() {
                completion.fail("camera_start_failed", "Camera startup is unavailable.")
                if (pendingArStart === completion) pendingArStart = null
            }
        }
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
                            "ARCore supplies pose and RGB. Check depth estimation on the controller."
                        }
                    )
                    completion.succeed()
                    if (pendingArStart === completion) pendingArStart = null
                }
            },
            acquireFrame = { frameDelivery.reserve(requestedCaptureId) },
            releaseFrame = { frameDelivery.release(requestedCaptureId, it) },
            onFrame = { frameId, frame ->
                activity.runOnUiThread {
                    if (captureId == requestedCaptureId && arCoreEngine === engine) {
                        emitArCoreFrame(requestedCaptureId, frameId, frame)
                    } else {
                        frameDelivery.release(requestedCaptureId, frameId)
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
                        if (ready) null else startResult,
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
                startResult,
                "ARCore could not start; CameraX RGB fallback is capturing at up to 5 fps."
            )
        }
    }

    private fun startCameraX(
        requestedCaptureId: String,
        result: PlatformResult?,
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
                analysis.setAnalyzer(analysisExecutor) { image -> analyze(image, requestedCaptureId) }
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
                    eventSink.success(mapOf("type" to "status", "state" to "failed",
                        "capture_id" to requestedCaptureId,
                        "detail" to (error.message ?: "CameraX fallback could not start.")))
                }
            }
        }, ContextCompat.getMainExecutor(activity))
    }

    private fun analyze(image: ImageProxy, id: String) {
        var reservedFrame: String? = null
        var posted = false
        try {
            val timestamp = image.imageInfo.timestamp
            if (!frameSequence.isDue(id, timestamp)) return
            val frameId = frameDelivery.reserve(id) ?: return
            reservedFrame = frameId
            val jpeg = YuvJpegEncoder.encode(image) ?: run {
                emitStatus("degraded", "This camera returned an unsupported pixel format.", id)
                return
            }
            val event = mapOf(
                "type" to "frame",
                "capture_id" to id,
                "frame_id" to frameId,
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
            activity.runOnUiThread {
                val sink = eventSink
                val sequence = frameSequence.accept(id, timestamp)
                if (sequence == null) frameDelivery.release(id, frameId)
                else sink.success(event + ("sequence" to sequence))
            }
            posted = true
        } catch (error: Exception) {
            emitStatus("degraded", error.message ?: "A camera frame could not be encoded.", id)
        } finally {
            if (!posted) reservedFrame?.let { frameDelivery.release(id, it) }
            image.close()
        }
    }

    private fun emitArCoreFrame(
        requestedCaptureId: String,
        frameId: String,
        frame: ArCoreCapturedFrame
    ) {
        val sink = eventSink
        val sequence = frameSequence.accept(requestedCaptureId, frame.timestampNanoseconds) ?: run {
            frameDelivery.release(requestedCaptureId, frameId)
            return
        }
        val event = linkedMapOf<String, Any?>(
            "type" to "frame",
            "capture_id" to requestedCaptureId,
            "frame_id" to frameId,
            "sequence" to sequence,
            "timestamp_ns" to frame.timestampNanoseconds,
            "rgb_bytes" to frame.rgbBytes,
            "metadata" to frame.metadata
        )
        frame.depthBytes?.let { event["depth_bytes"] = it }
        sink.success(event)
    }

    private fun stopCamera(state: String) {
        pendingArStart?.fail("capture_cancelled", "The mapping pass was cancelled during camera startup.")
        pendingArStart = null
        frameSequence.stop()
        frameDelivery.stop()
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

    private fun emitStatus(state: String, detail: String?, originatingCaptureId: String? = null) {
        activity.runOnUiThread {
            // Encoding may finish after stop or a different pass acquires the camera.
            if (originatingCaptureId != null && captureId != originatingCaptureId) return@runOnUiThread
            eventSink.success(
                mapOf("type" to "status", "state" to state, "detail" to detail) +
                    (originatingCaptureId?.let { mapOf("capture_id" to it) } ?: emptyMap())
            )
        }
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
        permissionResult?.error("host_destroyed", "Camera permission was interrupted.", null)
        permissionResult = null
    }
}

internal class DeviceCrypto(context: Context) {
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
