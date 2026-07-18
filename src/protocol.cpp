#include "lumen/protocol.hpp"

#include <cmath>
#include <iomanip>
#include <sstream>

namespace lumen {
namespace {

[[nodiscard]] std::string escapeJson(const std::string& value) {
    std::ostringstream output;
    for (const char character : value) {
        switch (character) {
        case '\\': output << "\\\\"; break;
        case '"': output << "\\\""; break;
        case '\n': output << "\\n"; break;
        case '\r': output << "\\r"; break;
        case '\t': output << "\\t"; break;
        default: output << character; break;
        }
    }
    return output.str();
}

} // namespace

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
           << "{\"schema\":1,\"session_id\":\"" << escapeJson(frame.sessionId)
           << "\",\"capture_id\":\"" << escapeJson(frame.captureId)
           << "\",\"camera_id\":\"" << escapeJson(frame.cameraId)
           << "\",\"timestamp_ns\":" << frame.monotonicTimestampNs
           << ",\"rgb\":\"" << escapeJson(frame.rgbPath.generic_string()) << '"';
    if (frame.depthPath) {
        output << ",\"depth\":\"" << escapeJson(frame.depthPath->generic_string()) << '"';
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
           << "{\"schema\":1,\"transaction_id\":\""
           << escapeJson(patch.transactionId)
           << "\",\"base_revision\":" << patch.baseRevision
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
    output << "{\"schema\":1,\"idempotency_key\":\""
           << escapeJson(command.idempotencyKey)
           << "\",\"timestamp_ns\":" << command.monotonicTimestampNs
           << ",\"zone_id\":\"" << escapeJson(command.zoneId)
           << "\",\"on\":" << (command.on ? "true" : "false")
           << ",\"reason\":\"" << escapeJson(command.reason) << "\"}";
    return output.str();
}

} // namespace lumen
