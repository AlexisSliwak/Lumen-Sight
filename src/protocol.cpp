#include "lumen/protocol.hpp"
#include "detail/json.hpp"

#include <cmath>
#include <iomanip>
#include <sstream>

namespace lumen {

double CameraIntrinsics::horizontalFovDegrees() const {
    if (width == 0 || focalX <= 0.0) return 0.0;
    return 2.0 * std::atan(static_cast<double>(width) / (2.0 * focalX))
        * 180.0 / 3.14159265358979323846;
}

double CameraIntrinsics::verticalFovDegrees() const {
    if (height == 0 || focalY <= 0.0) return 0.0;
    return 2.0 * std::atan(static_cast<double>(height) / (2.0 * focalY))
        * 180.0 / 3.14159265358979323846;
}

std::string serializeJson(const FramePacket& frame) {
    std::ostringstream output;
    output << std::setprecision(17)
           << "{\"schema\":1,\"session_id\":" << detail::quoteJsonString(frame.sessionId)
           << ",\"capture_id\":" << detail::quoteJsonString(frame.captureId)
           << ",\"camera_id\":" << detail::quoteJsonString(frame.cameraId)
           << ",\"timestamp_ns\":" << frame.monotonicTimestampNs
           << ",\"rgb\":" << detail::quoteJsonString(frame.rgbPath.generic_string());
    if (frame.depthPath) {
        output << ",\"depth\":" << detail::quoteJsonString(frame.depthPath->generic_string());
    }
    output << ",\"metric_depth\":" << (frame.metricDepth ? "true" : "false")
           << ",\"intrinsics\":{\"width\":" << frame.intrinsics.width
           << ",\"height\":" << frame.intrinsics.height
           << ",\"fx\":" << frame.intrinsics.focalX
           << ",\"fy\":" << frame.intrinsics.focalY
           << ",\"cx\":" << frame.intrinsics.principalX
           << ",\"cy\":" << frame.intrinsics.principalY << "}}";
    return output.str();
}

std::string serializeJson(const WorldPatchPacket& patch) {
    std::ostringstream output;
    output << std::setprecision(17)
           << "{\"schema\":1,\"transaction_id\":"
           << detail::quoteJsonString(patch.transactionId)
           << ",\"base_revision\":" << patch.baseRevision
           << ",\"confidence\":" << patch.confidence
           << ",\"qualified_frames\":" << patch.qualifiedFrames
           << ",\"evidence_span_ns\":" << patch.evidenceSpanNs
           << ",\"viewpoints\":" << patch.distinctViewpoints
           << ",\"metric_depth\":" << (patch.metricDepth ? "true" : "false")
           << ",\"pose_stable\":" << (patch.poseStable ? "true" : "false")
           << ",\"edit_count\":" << patch.edits.size() << '}';
    return output.str();
}

std::string serializeJson(const LightCommandPacket& command) {
    std::ostringstream output;
    output << "{\"schema\":1,\"idempotency_key\":"
           << detail::quoteJsonString(command.idempotencyKey)
           << ",\"timestamp_ns\":" << command.monotonicTimestampNs
           << ",\"zone_id\":" << detail::quoteJsonString(command.zoneId)
           << ",\"on\":" << (command.on ? "true" : "false")
           << ",\"reason\":" << detail::quoteJsonString(command.reason) << '}';
    return output.str();
}

} // namespace lumen
