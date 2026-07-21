package dev.lumensight.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class AndroidCaptureBackendTest {
    @Test
    fun keepsArCorePoseWhenAutomaticDepthIsUnavailable() {
        val support = ArCoreSupport(
            installed = true,
            poseTrackingAvailable = true,
            metricDepthAvailable = false,
            depthSupportKnown = true,
            detail = "ARCore RGB and pose"
        )

        assertEquals(
            AndroidCaptureBackend.ARCORE,
            preferredCaptureBackend(support)
        )
    }

    @Test
    fun usesCameraXOnlyWhenArCorePoseIsUnavailable() {
        val support = ArCoreSupport(
            installed = false,
            poseTrackingAvailable = false,
            metricDepthAvailable = false,
            depthSupportKnown = true,
            detail = "CameraX RGB"
        )

        assertEquals(
            AndroidCaptureBackend.CAMERAX,
            preferredCaptureBackend(support)
        )
    }
}
