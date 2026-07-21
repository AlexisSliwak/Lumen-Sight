#pragma once

#include "lumen/protocol.hpp"

#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace lumen {

enum class CaptureQuality { Good, Blurry, Dark, MotionTooFast, LowOverlap };

struct CaptureGuidance {
    CaptureQuality quality{CaptureQuality::Good};
    double blurScore{};
    double exposure{};
    double angularSpeedDegreesPerSecond{};
    double overlap{};
    std::string message;
};

[[nodiscard]] CaptureGuidance assessCaptureQuality(
    double blurScore, double exposure,
    double angularSpeedDegreesPerSecond, double overlap);

class CaptureSpool {
public:
    void append(FramePacket frame);
    [[nodiscard]] std::vector<FramePacket> pending(std::size_t maximum) const;
    void acknowledge(const std::string& captureId);
    [[nodiscard]] std::size_t pendingCount() const;
    void acceptPreview(PreviewChunk chunk);
    [[nodiscard]] std::uint64_t previewRevision() const { return previewRevision_; }
    [[nodiscard]] std::uint64_t previewWorldRevision() const {
        return previewWorldRevision_;
    }
    [[nodiscard]] const std::map<ChunkKey, PreviewChunk>& previewChunks() const {
        return previewChunks_;
    }

private:
    struct Entry {
        FramePacket frame;
        bool uploaded{};
    };
    std::deque<Entry> entries_;
    std::size_t pendingCount_{};
    std::uint64_t previewWorldRevision_{};
    std::uint64_t previewRevision_{};
    std::map<ChunkKey, PreviewChunk> previewChunks_;
};

} // namespace lumen
