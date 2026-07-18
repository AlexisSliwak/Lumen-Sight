#include "lumen/reconstruction.hpp"

#include <iostream>
#include <string>

int main(int argc, char** argv) {
    const std::size_t frameCount =
        argc > 1 ? static_cast<std::size_t>(std::stoul(argv[1])) : 30U;
    lumen::SimulatedReconstructionWorker worker;
    for (std::size_t index = 0; index < frameCount; ++index) {
        lumen::FramePacket frame;
        frame.sessionId = "local-session";
        frame.captureId = "walkthrough";
        frame.cameraId = "mobile";
        frame.monotonicTimestampNs = static_cast<std::int64_t>(index) * 110'000'000LL;
        frame.rgbPath = "synthetic/frame_" + std::to_string(index) + ".ppm";
        frame.poseConfidence = 0.98;
        frame.metricDepth = false;
        worker.submit(std::move(frame));
    }
    std::size_t previews{};
    while (worker.pollPreview()) ++previews;
    const auto patch = worker.pollPatch();
    std::cout << "frames=" << frameCount << " previews=" << previews
              << " patch=" << (patch ? "ready" : "pending") << '\n';
    if (patch) {
        const lumen::PatchAssessment assessment = lumen::assessPatch(*patch);
        std::cout << lumen::serializeJson(*patch) << '\n'
                  << "decision="
                  << (assessment.decision == lumen::PatchDecision::Commit
                      ? "commit" : assessment.decision == lumen::PatchDecision::Pending
                      ? "pending" : "reject")
                  << '\n';
    }
    return 0;
}
