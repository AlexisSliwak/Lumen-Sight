package dev.lumensight.mobile

internal class CaptureFrameSequence {
    private var captureId: String? = null
    private var nextSequence = 0L
    private var lastTimestamp = Long.MIN_VALUE

    @Synchronized
    fun start(id: String, firstSequence: Long) {
        captureId = id
        nextSequence = firstSequence
        lastTimestamp = Long.MIN_VALUE
    }

    @Synchronized
    fun stop() { captureId = null }

    @Synchronized
    fun isDue(id: String, timestamp: Long): Boolean = captureId == id &&
        (lastTimestamp == Long.MIN_VALUE || timestamp - lastTimestamp >= 200_000_000L)

    @Synchronized
    fun accept(id: String, timestamp: Long): Long? {
        if (!isDue(id, timestamp)) return null
        lastTimestamp = timestamp
        return nextSequence++
    }
}
