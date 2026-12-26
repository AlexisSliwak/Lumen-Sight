package dev.lumensight.mobile

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.media.Image
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES11Ext
import android.opengl.GLES20
import androidx.core.content.ContextCompat
import com.google.ar.core.Anchor
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Config
import com.google.ar.core.Coordinates2d
import com.google.ar.core.Frame
import com.google.ar.core.Session
import com.google.ar.core.TrackingState
import com.google.ar.core.exceptions.NotYetAvailableException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal data class ArCoreCapturedFrame(
    val timestampNanoseconds: Long,
    val rgbBytes: ByteArray,
    val depthBytes: ByteArray?,
    val metadata: Map<String, Any?>
)

internal class ArCoreCaptureEngine(
    private val activity: Activity,
    private val onReady: (metricDepthAvailable: Boolean) -> Unit,
    private val acquireFrame: () -> String?,
    private val releaseFrame: (String) -> Unit,
    private val onFrame: (String, ArCoreCapturedFrame) -> Unit,
    private val onStatus: (state: String, detail: String?) -> Unit,
    private val onFailure: (detail: String) -> Unit,
    private val onClosed: () -> Unit
) {
    companion object {
        private const val FRAME_INTERVAL_NS = 200_000_000L
        private const val IDLE_DELAY_MS = 5L
        private const val PAUSED_DELAY_MS = 20L

        fun probe(
            activity: Activity,
            installVerified: Boolean
        ): ArCoreSupport {
            val availability = ArCoreApk.getInstance().checkAvailability(activity)
            if (availability != ArCoreApk.Availability.SUPPORTED_INSTALLED) {
                val detail = when (availability) {
                    ArCoreApk.Availability.SUPPORTED_NOT_INSTALLED,
                    ArCoreApk.Availability.SUPPORTED_APK_TOO_OLD ->
                        "Google Play Services for AR is not installed and current; " +
                            "CameraX RGB capture will be used."
                    ArCoreApk.Availability.UNSUPPORTED_DEVICE_NOT_CAPABLE ->
                        "This device does not support ARCore; CameraX RGB capture will be used."
                    else ->
                        "ARCore availability has not resolved; CameraX RGB capture will be used."
                }
                return ArCoreSupport(
                    installed = false,
                    poseTrackingAvailable = false,
                    metricDepthAvailable = false,
                    depthSupportKnown = true,
                    detail = detail
                )
            }

            if (!installVerified ||
                ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return ArCoreSupport(
                    installed = true,
                    poseTrackingAvailable = false,
                    metricDepthAvailable = false,
                    depthSupportKnown = false,
                    detail = "ARCore is installed. Pose and metric Depth API support are " +
                        "verified when a mapping pass starts."
                )
            }

            var session: Session? = null
            return try {
                session = Session(activity)
                val metricDepth = session.isDepthModeSupported(Config.DepthMode.AUTOMATIC)
                ArCoreSupport(
                    installed = true,
                    poseTrackingAvailable = true,
                    metricDepthAvailable = metricDepth,
                    depthSupportKnown = true,
                    detail = if (metricDepth) {
                        "ARCore world tracking and metric Depth API capture are available."
                    } else {
                        "ARCore world tracking is available without automatic metric depth; " +
                            "RGB frames retain real pose and intrinsics."
                    }
                )
            } catch (error: Exception) {
                ArCoreSupport(
                    installed = true,
                    poseTrackingAvailable = false,
                    metricDepthAvailable = false,
                    depthSupportKnown = true,
                    detail = "ARCore could not initialize (${safeMessage(error)}); " +
                        "CameraX RGB capture will be used."
                )
            } finally {
                session?.close()
            }
        }

        private fun safeMessage(error: Exception): String =
            error.message?.takeIf(String::isNotBlank) ?: error.javaClass.simpleName
    }

    private val active = AtomicBoolean(false)
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "lumensight-arcore-capture")
    }

    @Volatile
    private var hostResumed = true

    @Volatile
    private var displayGeometry = readDisplayGeometry()

    fun start() {
        check(active.compareAndSet(false, true)) { "ARCore capture is already active." }
        executor.execute(::captureLoop)
    }

    fun stop() {
        active.set(false)
    }

    fun onHostResume() {
        hostResumed = true
    }

    fun onHostPause() {
        hostResumed = false
    }

    fun onDisplayGeometryChanged() {
        displayGeometry = readDisplayGeometry()
    }

    private fun captureLoop() {
        var egl: CameraEglContext? = null
        var session: Session? = null
        var anchor: Anchor? = null
        var sessionResumed = false
        var failure: String? = null
        try {
            egl = CameraEglContext()
            session = Session(activity)
            val metricDepthAvailable =
                session.isDepthModeSupported(Config.DepthMode.AUTOMATIC)
            val config = Config(session)
                .setUpdateMode(Config.UpdateMode.LATEST_CAMERA_IMAGE)
                .setFocusMode(Config.FocusMode.AUTO)
                .setPlaneFindingMode(Config.PlaneFindingMode.DISABLED)
                .setLightEstimationMode(Config.LightEstimationMode.DISABLED)
                .setDepthMode(
                    if (metricDepthAvailable) {
                        Config.DepthMode.AUTOMATIC
                    } else {
                        Config.DepthMode.DISABLED
                    }
                )
            session.configure(config)
            session.setCameraTextureName(egl.cameraTexture)
            onReady(metricDepthAvailable)

            var lastUpdatedTimestamp = Long.MIN_VALUE
            var lastEmittedTimestamp = Long.MIN_VALUE
            var appliedDisplayGeometry: DisplayGeometry? = null
            var tracking = false
            var lastTrackingFailure: String? = null
            var originLostReported = false
            while (active.get()) {
                if (!hostResumed) {
                    if (sessionResumed) {
                        session.pause()
                        sessionResumed = false
                        onStatus(
                            "paused",
                            "Mapping capture is paused while LumenSight is in the background."
                        )
                    }
                    Thread.sleep(PAUSED_DELAY_MS)
                    continue
                }
                if (!sessionResumed) {
                    egl.makeCurrent()
                    session.resume()
                    sessionResumed = true
                    onStatus(
                        "capturing",
                        if (metricDepthAvailable) {
                            "ARCore is capturing world pose, camera intrinsics, and metric depth."
                        } else {
                            "ARCore is capturing RGB with real world pose and camera intrinsics."
                        }
                    )
                }

                egl.makeCurrent()
                val geometry = displayGeometry
                if (geometry != appliedDisplayGeometry) {
                    session.setDisplayGeometry(
                        geometry.rotation,
                        geometry.width,
                        geometry.height
                    )
                    appliedDisplayGeometry = geometry
                }
                val frame = session.update()
                val timestamp = frame.timestamp
                if (timestamp <= 0L || timestamp == lastUpdatedTimestamp) {
                    Thread.sleep(IDLE_DELAY_MS)
                    continue
                }
                lastUpdatedTimestamp = timestamp

                val camera = frame.camera
                if (camera.trackingState != TrackingState.TRACKING) {
                    val trackingFailure = camera.trackingFailureReason.name
                    if (tracking || trackingFailure != lastTrackingFailure) {
                        onStatus(
                            "degraded",
                            trackingGuidance(trackingFailure)
                        )
                    }
                    tracking = false
                    lastTrackingFailure = trackingFailure
                    Thread.sleep(IDLE_DELAY_MS)
                    continue
                }
                if (!tracking) {
                    tracking = true
                    lastTrackingFailure = null
                    onStatus(
                        "capturing",
                        if (metricDepthAvailable) {
                            "ARCore tracking is stable; metric depth is captured when available."
                        } else {
                            "ARCore tracking is stable. Depth estimation requires a configured controller."
                        }
                    )
                }
                if (
                    lastEmittedTimestamp != Long.MIN_VALUE &&
                    timestamp - lastEmittedTimestamp < FRAME_INTERVAL_NS
                ) {
                    Thread.sleep(IDLE_DELAY_MS)
                    continue
                }

                if (anchor == null) {
                    anchor = session.createAnchor(ArCoreFrameEncoding.passOrigin(camera.pose))
                }
                if (anchor.trackingState != TrackingState.TRACKING) {
                    if (!originLostReported) {
                        originLostReported = true
                        onStatus(
                            "degraded",
                            "ARCore lost the mapping origin. Stop and restart this pass."
                        )
                    }
                    Thread.sleep(IDLE_DELAY_MS)
                    continue
                }
                originLostReported = false

                val frameId = acquireFrame()
                if (frameId == null) {
                    Thread.sleep(IDLE_DELAY_MS)
                    continue
                }
                var delivered = false
                try {
                    val captured = captureFrame(
                        frame = frame,
                        anchor = anchor,
                        metricDepthAvailable = metricDepthAvailable
                    )
                    if (captured != null) {
                        lastEmittedTimestamp = timestamp
                        onFrame(frameId, captured)
                        delivered = true
                    }
                } finally {
                    if (!delivered) releaseFrame(frameId)
                }
                Thread.sleep(IDLE_DELAY_MS)
            }
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            if (active.get()) failure = "ARCore capture was interrupted."
        } catch (error: Exception) {
            if (active.get()) {
                failure = "ARCore capture failed (${safeMessage(error)})."
            }
        } finally {
            active.set(false)
            try {
                anchor?.detach()
            } catch (_: Exception) {
                // Continue releasing the session and GL resources.
            }
            if (sessionResumed) {
                try {
                    session?.pause()
                } catch (_: Exception) {
                    // Closing the session below remains authoritative.
                }
            }
            try {
                session?.close()
            } catch (_: Exception) {
                // The camera lease is also released by process/lifecycle teardown.
            }
            try {
                egl?.close()
            } catch (_: Exception) {
                // Do not suppress the capture failure or the closed callback.
            }
            try {
                failure?.let(onFailure)
            } finally {
                onClosed()
                executor.shutdown()
            }
        }
    }

    private fun captureFrame(
        frame: Frame,
        anchor: Anchor,
        metricDepthAvailable: Boolean
    ): ArCoreCapturedFrame? {
        val cameraImage = try {
            frame.acquireCameraImage()
        } catch (_: NotYetAvailableException) {
            return null
        }
        val rgbBytes: ByteArray
        val rgbTimestamp: Long
        val rgbWidth: Int
        val rgbHeight: Int
        cameraImage.use {
            rgbBytes = YuvJpegEncoder.encode(it) ?: run {
                onStatus("degraded", "ARCore returned an unsupported camera pixel format.")
                return null
            }
            rgbTimestamp = it.timestamp
            rgbWidth = it.width
            rgbHeight = it.height
        }

        var depth: EncodedDepth? = null
        if (metricDepthAvailable) {
            try {
                frame.acquireDepthImage16Bits().use {
                    depth = encodeDepth(it, frame)
                }
            } catch (_: NotYetAvailableException) {
                // Depth from motion is legitimately absent until tracking has enough parallax.
            }
        }

        val camera = frame.camera
        val relativePose = anchor.pose.inverse().compose(camera.pose)
        val poseMatrix = FloatArray(16)
        relativePose.toMatrix(poseMatrix, 0)
        val intrinsics = camera.imageIntrinsics
        val focalLength = intrinsics.focalLength
        val principalPoint = intrinsics.principalPoint
        val dimensions = intrinsics.imageDimensions
        val metadata = linkedMapOf<String, Any?>(
            "rgb_format" to "jpeg",
            "width" to rgbWidth,
            "height" to rgbHeight,
            "rgb_timestamp_ns" to rgbTimestamp,
            "metric_depth" to (depth != null),
            "depth_format" to if (depth == null) "none" else "float32_meters",
            "depth_endianness" to if (depth == null) "none" else "little",
            "depth_width" to (depth?.width ?: 0),
            "depth_height" to (depth?.height ?: 0),
            "depth_bytes_per_row" to (depth?.bytesPerRow ?: 0),
            "depth_timestamp_ns" to (depth?.timestampNanoseconds ?: 0L),
            "depth_uv_to_rgb_pixels" to (depth?.depthUvToRgbPixels ?: emptyList<Double>()),
            "depth_uv_corner_order" to if (depth == null) {
                "none"
            } else {
                "top_left,top_right,bottom_right,bottom_left"
            },
            "pose_transform_column_major" to ArCoreFrameEncoding.doubles(poseMatrix),
            "pose_reference" to "arcore_pass_anchor",
            "pose_units" to "meters",
            "pose_coordinate_system" to "right_handed_x_right_y_up_minus_z_forward",
            "intrinsics_column_major" to
                ArCoreFrameEncoding.intrinsicsColumnMajor(focalLength, principalPoint),
            "intrinsics_width" to dimensions[0],
            "intrinsics_height" to dimensions[1],
            "intrinsics_reference" to "unrotated_cpu_image_pixels",
            "pose_confidence" to 1.0,
            "tracking_state" to "tracking",
            "source" to "android_arcore"
        )
        return ArCoreCapturedFrame(
            timestampNanoseconds = frame.timestamp,
            rgbBytes = rgbBytes,
            depthBytes = depth?.bytes,
            metadata = metadata
        )
    }

    private fun encodeDepth(image: Image, frame: Frame): EncodedDepth? {
        val plane = image.planes.firstOrNull() ?: return null
        val bytes = try {
            ArCoreFrameEncoding.depthMillimetersToFloatMeters(
                width = image.width,
                height = image.height,
                pixelStride = plane.pixelStride,
                rowStride = plane.rowStride,
                source = plane.buffer
            )
        } catch (error: IllegalArgumentException) {
            onStatus("degraded", error.message ?: "ARCore depth data was malformed.")
            return null
        }
        val depthCorners = floatArrayOf(
            0.0f, 0.0f,
            1.0f, 0.0f,
            1.0f, 1.0f,
            0.0f, 1.0f
        )
        val rgbCorners = FloatArray(depthCorners.size)
        frame.transformCoordinates2d(
            Coordinates2d.TEXTURE_NORMALIZED,
            depthCorners,
            Coordinates2d.IMAGE_PIXELS,
            rgbCorners
        )
        return EncodedDepth(
            bytes = bytes,
            width = image.width,
            height = image.height,
            bytesPerRow = image.width * Float.SIZE_BYTES,
            timestampNanoseconds = image.timestamp,
            depthUvToRgbPixels = ArCoreFrameEncoding.doubles(rgbCorners)
        )
    }

    private fun trackingGuidance(reason: String): String = when (reason) {
        "INSUFFICIENT_LIGHT" ->
            "ARCore tracking paused because the scene is too dark."
        "EXCESSIVE_MOTION" ->
            "ARCore tracking paused. Move the phone more slowly."
        "INSUFFICIENT_FEATURES" ->
            "ARCore tracking paused. Aim at textured walls, corners, or floor boundaries."
        "CAMERA_UNAVAILABLE" ->
            "ARCore tracking paused because the camera is unavailable."
        else ->
            "ARCore is reacquiring a stable world pose."
    }

    @Suppress("DEPRECATION")
    private fun readDisplayGeometry(): DisplayGeometry {
        val metrics = activity.resources.displayMetrics
        return DisplayGeometry(
            rotation = activity.windowManager.defaultDisplay.rotation,
            width = metrics.widthPixels.coerceAtLeast(1),
            height = metrics.heightPixels.coerceAtLeast(1)
        )
    }

    private data class DisplayGeometry(
        val rotation: Int,
        val width: Int,
        val height: Int
    )

    private data class EncodedDepth(
        val bytes: ByteArray,
        val width: Int,
        val height: Int,
        val bytesPerRow: Int,
        val timestampNanoseconds: Long,
        val depthUvToRgbPixels: List<Double>
    )

    private class CameraEglContext : AutoCloseable {
        private var display: EGLDisplay = EGL14.EGL_NO_DISPLAY
        private var context: EGLContext = EGL14.EGL_NO_CONTEXT
        private var surface: EGLSurface = EGL14.EGL_NO_SURFACE
        private var texture = 0
        private var closed = false
        val cameraTexture: Int
            get() = texture

        init {
            try {
                display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
                check(display != EGL14.EGL_NO_DISPLAY) { "EGL display is unavailable." }
                val version = IntArray(2)
                check(EGL14.eglInitialize(display, version, 0, version, 1)) {
                    "EGL initialization failed."
                }

                val attributes = intArrayOf(
                    EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                    EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                    EGL14.EGL_RED_SIZE, 8,
                    EGL14.EGL_GREEN_SIZE, 8,
                    EGL14.EGL_BLUE_SIZE, 8,
                    EGL14.EGL_ALPHA_SIZE, 8,
                    EGL14.EGL_NONE
                )
                val configs = arrayOfNulls<EGLConfig>(1)
                val configCount = IntArray(1)
                check(
                    EGL14.eglChooseConfig(
                        display,
                        attributes,
                        0,
                        configs,
                        0,
                        configs.size,
                        configCount,
                        0
                    ) && configCount[0] > 0
                ) {
                    "A compatible EGL configuration is unavailable."
                }
                val config = checkNotNull(configs[0])
                context = EGL14.eglCreateContext(
                    display,
                    config,
                    EGL14.EGL_NO_CONTEXT,
                    intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE),
                    0,
                )
                check(context != EGL14.EGL_NO_CONTEXT) {
                    "EGL context creation failed."
                }
                surface = EGL14.eglCreatePbufferSurface(
                    display,
                    config,
                    intArrayOf(
                        EGL14.EGL_WIDTH, 1,
                        EGL14.EGL_HEIGHT, 1,
                        EGL14.EGL_NONE
                    ),
                    0
                )
                check(surface != EGL14.EGL_NO_SURFACE) {
                    "EGL surface creation failed."
                }
                makeCurrent()

                val textures = IntArray(1)
                GLES20.glGenTextures(1, textures, 0)
                texture = textures[0]
                check(texture != 0) { "ARCore camera texture creation failed." }
                GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texture)
                GLES20.glTexParameteri(
                    GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                    GLES20.GL_TEXTURE_MIN_FILTER,
                    GLES20.GL_LINEAR
                )
                GLES20.glTexParameteri(
                    GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                    GLES20.GL_TEXTURE_MAG_FILTER,
                    GLES20.GL_LINEAR
                )
                GLES20.glTexParameteri(
                    GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                    GLES20.GL_TEXTURE_WRAP_S,
                    GLES20.GL_CLAMP_TO_EDGE
                )
                GLES20.glTexParameteri(
                    GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                    GLES20.GL_TEXTURE_WRAP_T,
                    GLES20.GL_CLAMP_TO_EDGE
                )
                check(GLES20.glGetError() == GLES20.GL_NO_ERROR) {
                    "ARCore camera texture configuration failed."
                }
            } catch (error: Exception) {
                close()
                throw error
            }
        }

        fun makeCurrent() {
            check(EGL14.eglMakeCurrent(display, surface, surface, context)) {
                "The ARCore EGL context could not be made current."
            }
        }

        override fun close() {
            if (closed) return
            closed = true
            if (display == EGL14.EGL_NO_DISPLAY) return
            try {
                if (
                    context != EGL14.EGL_NO_CONTEXT &&
                    surface != EGL14.EGL_NO_SURFACE &&
                    EGL14.eglMakeCurrent(display, surface, surface, context) &&
                    texture != 0
                ) {
                    GLES20.glDeleteTextures(1, intArrayOf(texture), 0)
                }
            } finally {
                EGL14.eglMakeCurrent(
                    display,
                    EGL14.EGL_NO_SURFACE,
                    EGL14.EGL_NO_SURFACE,
                    EGL14.EGL_NO_CONTEXT
                )
                if (surface != EGL14.EGL_NO_SURFACE) {
                    EGL14.eglDestroySurface(display, surface)
                }
                if (context != EGL14.EGL_NO_CONTEXT) {
                    EGL14.eglDestroyContext(display, context)
                }
                EGL14.eglTerminate(display)
            }
        }
    }
}
