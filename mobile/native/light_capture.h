#pragma once

#ifdef __cplusplus
extern "C" {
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
LumenCaptureQuality lumen_assess_capture_quality(
    double blur_score,
    double exposure,
    double angular_speed_degrees_per_second,
    double overlap);

#ifdef __cplusplus
}
#endif
