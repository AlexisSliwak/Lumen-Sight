package dev.lumensight.mobile

import org.junit.Assert.*
import org.junit.Test

class CaptureFrameDeliveryTest {
    @Test fun stalledConsumerAdmitsOnlyOneFrameBeforeEncoding() {
        val delivery = CaptureFrameDelivery()
        delivery.start("pass")
        val first = requireNotNull(delivery.reserve("pass"))
        repeat(10_000) { assertNull(delivery.reserve("pass")) }
        delivery.release("wrong-pass", first)
        delivery.release("pass", "wrong-frame")
        assertNull(delivery.reserve("pass"))
        delivery.release("pass", first)
        val next = requireNotNull(delivery.reserve("pass"))
        assertNotEquals(first, next)
        delivery.release("pass", first)
        assertNull(delivery.reserve("pass"))
    }

    @Test fun stoppedPassCannotAdmitOrReleaseTheNewPass() {
        val delivery = CaptureFrameDelivery()
        delivery.start("old")
        val old = requireNotNull(delivery.reserve("old"))
        delivery.stop()
        assertNull(delivery.reserve("old"))
        delivery.start("new")
        val fresh = requireNotNull(delivery.reserve("new"))
        delivery.release("old", old)
        assertNull(delivery.reserve("new"))
        delivery.release("new", fresh)
        assertNotNull(delivery.reserve("new"))
    }

    @Test fun failedEncodingCanRetryWithoutConsumingASequence() {
        val delivery = CaptureFrameDelivery()
        val sequences = CaptureFrameSequence()
        delivery.start("pass")
        sequences.start("pass", 7)
        val failed = requireNotNull(delivery.reserve("pass"))
        delivery.release("pass", failed)
        assertNotNull(delivery.reserve("pass"))
        assertEquals(7L, sequences.accept("pass", 200_000_000L))
    }
}
