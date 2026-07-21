#pragma once

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#define LUMEN_CAPTURE_EXPORT __declspec(dllexport)
#else
#define LUMEN_CAPTURE_EXPORT \
    __attribute__((visibility("default"))) __attribute__((used))
#endif

typedef struct LumenCaptureQuality {
    int quality;
    double blur_score;
    double exposure;
    double angular_speed_degrees_per_second;
    double overlap;
} LumenCaptureQuality;

// Stable C ABI used by Flutter FFI on Android and iOS. The implementation
// delegates to the same deterministic thresholds as lumen::assessCaptureQuality.
LUMEN_CAPTURE_EXPORT LumenCaptureQuality lumen_assess_capture_quality(
    double blur_score,
    double exposure,
    double angular_speed_degrees_per_second,
    double overlap);

#ifdef __cplusplus
}
#endif

#undef LUMEN_CAPTURE_EXPORT
