#include "light_capture.h"

LumenCaptureQuality lumen_assess_capture_quality(
    double blur_score,
    double exposure,
    double angular_speed_degrees_per_second,
    double overlap) {
    int quality = 0;
    if (exposure < 0.15) quality = 2;
    else if (blur_score < 0.35) quality = 1;
    else if (angular_speed_degrees_per_second > 90.0) quality = 3;
    else if (overlap < 0.55) quality = 4;
    return {
        quality,
        blur_score,
        exposure,
        angular_speed_degrees_per_second,
        overlap,
    };
}
