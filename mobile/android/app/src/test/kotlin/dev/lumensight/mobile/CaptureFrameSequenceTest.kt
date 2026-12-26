package dev.lumensight.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptureFrameSequenceTest {
    @Test
    fun oldEncodingCannotConsumeTheNextPassSequence() {
        val frames = CaptureFrameSequence()
        frames.start("old", 0)
        assertTrue(frames.isDue("old", 200_000_000L))
        // Encoding runs on the analyzer executor while the UI stops and starts.
        frames.stop()
        frames.start("new", 7)
        assertNull(frames.accept("old", 200_000_000L))
        assertEquals(7L, frames.accept("new", 400_000_000L))
        assertNull(frames.accept("new", 500_000_000L))
        assertEquals(8L, frames.accept("new", 600_000_000L))
        frames.stop()
        assertNull(frames.accept("new", 800_000_000L))
    }
}
