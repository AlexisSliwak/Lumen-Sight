package dev.lumensight.mobile

internal data class ArCoreSupport(
    val installed: Boolean,
    val poseTrackingAvailable: Boolean,
    val metricDepthAvailable: Boolean,
    val depthSupportKnown: Boolean,
    val detail: String
)

internal enum class AndroidCaptureBackend {
    ARCORE,
    CAMERAX
}

internal fun preferredCaptureBackend(
    support: ArCoreSupport
): AndroidCaptureBackend =
    if (support.poseTrackingAvailable) {
        AndroidCaptureBackend.ARCORE
    } else {
        AndroidCaptureBackend.CAMERAX
    }
