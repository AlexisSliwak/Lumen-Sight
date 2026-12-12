package dev.lumensight.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class CaptureStartCompletionTest {
    @Test
    fun cancellationSettlesStartupAndIgnoresLateReadyOrFailure() {
        val replies = mutableListOf<String>()
        val completion = CaptureStartCompletion(
            onSuccess = { replies.add("ready") },
            onFailure = { code, _ -> replies.add(code) }
        )
        completion.fail("capture_cancelled", "Cancelled")
        completion.succeed()
        completion.fail("camera_start_failed", "Late error")
        assertEquals(listOf("capture_cancelled"), replies)
    }

    @Test
    fun successfulStartupIsNotRepliedToAgainWhenPassStops() {
        val replies = mutableListOf<String>()
        val completion = CaptureStartCompletion(
            onSuccess = { replies.add("ready") },
            onFailure = { code, _ -> replies.add(code) }
        )
        completion.succeed()
        completion.fail("capture_cancelled", "Stopped")
        assertEquals(listOf("ready"), replies)
    }
}
