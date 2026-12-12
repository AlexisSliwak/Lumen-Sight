package dev.lumensight.mobile

/** Owns one native start reply even when cancellation races a delayed callback. */
internal class CaptureStartCompletion(
    private val onSuccess: () -> Unit,
    private val onFailure: (String, String) -> Unit
) {
    private var pending = true

    fun succeed() {
        if (!pending) return
        pending = false
        onSuccess()
    }

    fun fail(code: String, detail: String) {
        if (!pending) return
        pending = false
        onFailure(code, detail)
    }
}
