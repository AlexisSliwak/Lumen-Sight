#include "lumen/adapters.hpp"

#include <functional>
#include <iomanip>
#include <iterator>
#include <sstream>
#include <utility>

namespace lumen {

VectorFrameSource::VectorFrameSource(std::vector<FramePacket> frames)
    : frames_(
          std::make_move_iterator(frames.begin()),
          std::make_move_iterator(frames.end())) {}

std::optional<FramePacket> VectorFrameSource::nextFrame() {
    if (frames_.empty()) return std::nullopt;
    FramePacket result = std::move(frames_.front());
    frames_.pop_front();
    return result;
}

InferenceResult SyntheticInferenceBackend::infer(const FramePacket& frame) {
    InferenceResult result;
    if (frame.rgbPath.empty()) {
        result.diagnostics.push_back("missing_rgb");
        return result;
    }
    if (frame.poseConfidence < 0.5) {
        result.diagnostics.push_back("low_pose_confidence");
        return result;
    }
    PersonObservationPacket person;
    person.cameraId = frame.cameraId;
    person.trackHint = "synthetic-person";
    person.monotonicTimestampNs = frame.monotonicTimestampNs;
    person.headPositionCamera = {0.0, 0.0, 2.0};
    person.headPositionWorld = frame.worldPoseHint
        ? frame.worldPoseHint->position + Vec3{0.0, -0.4, 2.0}
        : Vec3{0.0, 1.6, 2.0};
    person.gazeWorld = {0.0, 0.0, 1.0};
    person.faceConfidence = 0.96;
    person.poseConfidence = frame.poseConfidence;
    result.people.push_back(person);
    return result;
}

MockOutputAdapter::MockOutputAdapter(bool shadowMode)
    : shadowMode_(shadowMode) {}

bool MockOutputAdapter::send(const LightCommandPacket& command) {
    if (idempotencyKeys_.contains(command.idempotencyKey)) {
        return true;
    }
    if (failuresRemaining_ > 0) {
        --failuresRemaining_;
        return false;
    }
    idempotencyKeys_.insert(command.idempotencyKey);
    shadowLog_.push_back(command);
    if (!shadowMode_) accepted_.push_back(command);
    return true;
}

void MockOutputAdapter::failNext(std::size_t count) {
    failuresRemaining_ += count;
}

PairingAuthority::PairingAuthority(std::string secret)
    : secret_(std::move(secret)) {}

std::string PairingAuthority::issue(
    const std::string& deviceId, std::int64_t expiresAtNs) const {
    const std::string payload = deviceId + ':' + std::to_string(expiresAtNs);
    const std::size_t signature = std::hash<std::string>{}(secret_ + ':' + payload);
    std::ostringstream output;
    output << payload << ':' << std::hex << signature;
    return output.str();
}

bool PairingAuthority::validate(
    const std::string& token, const std::string& deviceId,
    std::int64_t nowNs) const {
    const std::size_t first = token.find(':');
    const std::size_t second = token.find(':', first == std::string::npos ? first : first + 1);
    if (first == std::string::npos || second == std::string::npos) return false;
    if (token.substr(0, first) != deviceId) return false;
    std::int64_t expiry{};
    try {
        expiry = std::stoll(token.substr(first + 1, second - first - 1));
    } catch (...) {
        return false;
    }
    if (nowNs > expiry) return false;
    return issue(deviceId, expiry) == token;
}

} // namespace lumen
