package dev.lumensight.mobile

import java.util.UUID

/** Bounds encoded camera data through JS receipt, not merely through the camera analyzer. */
internal class CaptureFrameDelivery {
    private var captureId: String? = null
    private var pendingFrame: String? = null

    @Synchronized fun start(id: String) { captureId = id; pendingFrame = null }
    @Synchronized fun stop() { captureId = null; pendingFrame = null }
    @Synchronized fun reserve(id: String): String? {
        if (captureId != id || pendingFrame != null) return null
        return UUID.randomUUID().toString().also { pendingFrame = it }
    }
    @Synchronized fun release(id: String, frame: String) {
        if (captureId == id && pendingFrame == frame) pendingFrame = null
    }
}
