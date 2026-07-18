#include "lumen/mobile_capture.hpp"

#include <iostream>
#include <string>

int main() {
    lumen::CaptureSpool spool;
    for (int index = 0; index < 5; ++index) {
        lumen::FramePacket frame;
        frame.sessionId = "phone-session";
        frame.captureId = "frame-" + std::to_string(index);
        frame.cameraId = "phone";
        frame.monotonicTimestampNs = index * 100'000'000LL;
        frame.rgbPath = "capture/" + frame.captureId + ".heic";
        frame.poseConfidence = 0.9;
        spool.append(std::move(frame));
    }
    const lumen::CaptureGuidance guidance =
        lumen::assessCaptureQuality(0.8, 0.7, 24.0, 0.72);
    for (const lumen::FramePacket& frame : spool.pending(2)) {
        spool.acknowledge(frame.captureId);
    }
    std::cout << "guidance=\"" << guidance.message << "\" pending="
              << spool.pendingCount()
              << " (capture remains safe while disconnected)\n";
    return spool.pendingCount() == 3U ? 0 : 1;
}
