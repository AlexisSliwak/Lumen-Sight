#include "lumen/mobile_capture.hpp"

#include <algorithm>

namespace lumen {

CaptureGuidance assessCaptureQuality(
    double blurScore, double exposure,
    double angularSpeedDegreesPerSecond, double overlap) {
    CaptureGuidance result{
        CaptureQuality::Good, blurScore, exposure,
        angularSpeedDegreesPerSecond, overlap, "Capture quality is good",
    };
    if (exposure < 0.15) {
        result.quality = CaptureQuality::Dark;
        result.message = "Add light or slow down";
    } else if (blurScore < 0.35) {
        result.quality = CaptureQuality::Blurry;
        result.message = "Hold the phone steadier";
    } else if (angularSpeedDegreesPerSecond > 90.0) {
        result.quality = CaptureQuality::MotionTooFast;
        result.message = "Turn more slowly";
    } else if (overlap < 0.55) {
        result.quality = CaptureQuality::LowOverlap;
        result.message = "Point back toward the previous view";
    }
    return result;
}

void CaptureSpool::append(FramePacket frame) {
    entries_.push_back({std::move(frame), false});
    ++pendingCount_;
}

std::vector<FramePacket> CaptureSpool::pending(std::size_t maximum) const {
    std::vector<FramePacket> result;
    if (maximum == 0) return result;
    result.reserve(std::min(maximum, entries_.size()));
    for (const Entry& entry : entries_) {
        if (!entry.uploaded) {
            result.push_back(entry.frame);
            if (result.size() == maximum) break;
        }
    }
    return result;
}

void CaptureSpool::acknowledge(const std::string& captureId) {
    for (Entry& entry : entries_) {
        if (entry.frame.captureId == captureId) {
            if (!entry.uploaded) {
                entry.uploaded = true;
                --pendingCount_;
            }
            break;
        }
    }
    while (!entries_.empty() && entries_.front().uploaded) {
        entries_.pop_front();
    }
}

std::size_t CaptureSpool::pendingCount() const {
    return pendingCount_;
}

void CaptureSpool::acceptPreview(PreviewChunk chunk) {
    if (chunk.worldRevision < previewWorldRevision_) return;
    if (chunk.worldRevision == previewWorldRevision_
        && chunk.previewRevision < previewRevision_) {
        return;
    }
    if (chunk.worldRevision > previewWorldRevision_
        || chunk.previewRevision > previewRevision_) {
        previewChunks_.clear();
        previewWorldRevision_ = chunk.worldRevision;
        previewRevision_ = chunk.previewRevision;
    } else {
        previewWorldRevision_ = chunk.worldRevision;
    }
    previewChunks_[chunk.chunk] = std::move(chunk);
}

} // namespace lumen
