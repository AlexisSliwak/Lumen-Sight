#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <stdexcept>

namespace lumen {
namespace {

[[nodiscard]] Vec3 rotateEuler(const Vec3& value, const Vec3& degrees) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double pitch = degrees.x * radians;
    const double yaw = degrees.y * radians;
    const double roll = degrees.z * radians;

    Vec3 result = value;
    result = {
        result.x,
        result.y * std::cos(pitch) - result.z * std::sin(pitch),
        result.y * std::sin(pitch) + result.z * std::cos(pitch),
    };
    result = {
        result.x * std::cos(yaw) + result.z * std::sin(yaw),
        result.y,
        -result.x * std::sin(yaw) + result.z * std::cos(yaw),
    };
    result = {
        result.x * std::cos(roll) - result.y * std::sin(roll),
        result.x * std::sin(roll) + result.y * std::cos(roll),
        result.z,
    };
    return result;
}

} // namespace

PatchAssessment assessPatch(const WorldPatchPacket& patch, const PatchPolicy& policy) {
    PatchAssessment result;
    if (patch.transactionId.empty()) result.reasons.push_back("missing_transaction_id");
    if (patch.edits.empty()) result.reasons.push_back("empty_patch");
    if (patch.confidence < policy.minimumConfidence) {
        result.reasons.push_back("confidence_below_threshold");
    }
    if (patch.qualifiedFrames < policy.minimumQualifiedFrames) {
        result.reasons.push_back("insufficient_frames");
    }
    if (patch.evidenceSpanNs < policy.minimumEvidenceSpanNs) {
        result.reasons.push_back("insufficient_evidence_span");
    }
    if (!patch.poseStable) result.reasons.push_back("unstable_pose");
    if (!patch.metricDepth && patch.distinctViewpoints < policy.minimumViewpoints) {
        result.reasons.push_back("needs_multiple_viewpoints_or_metric_depth");
    }
    if (patch.baseRevision == std::numeric_limits<std::uint64_t>::max()) {
        result.reasons.push_back("invalid_base_revision");
    }

    if (std::find(result.reasons.begin(), result.reasons.end(), "missing_transaction_id")
            != result.reasons.end()
        || std::find(result.reasons.begin(), result.reasons.end(), "empty_patch")
            != result.reasons.end()
        || std::find(result.reasons.begin(), result.reasons.end(), "invalid_base_revision")
            != result.reasons.end()) {
        result.decision = PatchDecision::Reject;
    } else if (result.reasons.empty()) {
        result.decision = PatchDecision::Commit;
    } else {
        result.decision = PatchDecision::Pending;
    }
    return result;
}

bool suppressAsClutter(const DetectedObject& object) {
    if (object.userLocked || object.persistent
        || object.semantic == SemanticClass::Structure
        || object.semantic == SemanticClass::Door
        || object.semantic == SemanticClass::Window
        || object.semantic == SemanticClass::Fixture) {
        return false;
    }
    const Vec3 size = object.bounds.max - object.bounds.min;
    std::array<double, 3> dimensions{std::abs(size.x), std::abs(size.y), std::abs(size.z)};
    std::sort(dimensions.begin(), dimensions.end());
    const double volume = dimensions[0] * dimensions[1] * dimensions[2];
    return (dimensions[0] < 0.05 && dimensions[1] < 0.05) || volume < 0.003;
}

SyntheticFrame SyntheticRenderer::render(
    const ISpatialQuery& world,
    const Pose& camera,
    const CameraIntrinsics& intrinsics,
    std::uint32_t sampleWidth,
    std::uint32_t sampleHeight) {
    if (sampleWidth == 0 || sampleHeight == 0) {
        throw std::invalid_argument("Synthetic render dimensions must be positive");
    }
    SyntheticFrame frame;
    frame.width = sampleWidth;
    frame.height = sampleHeight;
    frame.rgb.resize(static_cast<std::size_t>(sampleWidth) * sampleHeight * 3U);
    frame.depthM.resize(static_cast<std::size_t>(sampleWidth) * sampleHeight,
                        std::numeric_limits<float>::infinity());

    const double aspect = static_cast<double>(sampleWidth) / sampleHeight;
    const double verticalFov = intrinsics.verticalFovDegrees() > 0.0
        ? intrinsics.verticalFovDegrees() : 60.0;
    const double tangent = std::tan(verticalFov * 0.5 * 3.14159265358979323846 / 180.0);
    const double farM = intrinsics.farM > 0.0 ? intrinsics.farM : 30.0;

    for (std::uint32_t y = 0; y < sampleHeight; ++y) {
        for (std::uint32_t x = 0; x < sampleWidth; ++x) {
            const double normalizedX =
                (2.0 * (static_cast<double>(x) + 0.5) / sampleWidth - 1.0)
                * aspect * tangent;
            const double normalizedY =
                (1.0 - 2.0 * (static_cast<double>(y) + 0.5) / sampleHeight)
                * tangent;
            const Vec3 direction = normalized(rotateEuler(
                {normalizedX, normalizedY, 1.0}, camera.rotationEulerDegrees));
            const Vec3 end = camera.position + direction * farM;
            const std::optional<SpatialHit> hit = world.firstHit(camera.position, end);
            const std::size_t pixel =
                static_cast<std::size_t>(y) * sampleWidth + x;
            if (hit) {
                const double depth = distance(camera.position, hit->point);
                frame.depthM[pixel] = static_cast<float>(depth);
                const std::uint8_t shade = static_cast<std::uint8_t>(
                    std::clamp(230.0 - depth * 6.0, 35.0, 230.0));
                frame.rgb[pixel * 3U] = hit->material == Material::Mirror ? 90U : shade;
                frame.rgb[pixel * 3U + 1U] =
                    hit->material == Material::Mirror ? 170U : shade;
                frame.rgb[pixel * 3U + 2U] =
                    hit->material == Material::Mirror ? 220U : shade;
            } else {
                frame.rgb[pixel * 3U] = 14U;
                frame.rgb[pixel * 3U + 1U] = 20U;
                frame.rgb[pixel * 3U + 2U] = 30U;
            }
        }
    }
    return frame;
}

ReconstructionCoordinator::ReconstructionCoordinator(
    IWorldStore& store, PatchPolicy policy)
    : store_(store), policy_(policy) {}

PatchAssessment ReconstructionCoordinator::submit(const WorldPatchPacket& patch) {
    if (patch.baseRevision != store_.snapshot().revision) {
        return {PatchDecision::Reject, {"stale_base_revision"}};
    }
    PatchAssessment assessment = assessPatch(patch, policy_);
    if (assessment.decision == PatchDecision::Commit) {
        store_.apply({
            patch.transactionId,
            "reconstruction",
            0,
            patch.edits,
        });
        pending_.erase(patch.transactionId);
    } else if (assessment.decision == PatchDecision::Pending) {
        pending_[patch.transactionId] = patch;
    }
    return assessment;
}

std::optional<WorldSnapshot> ReconstructionCoordinator::undoAutomaticPatch() {
    if (!store_.canUndo()) return std::nullopt;
    return store_.undo();
}

SimulatedReconstructionWorker::SimulatedReconstructionWorker(std::uint64_t baseRevision)
    : baseRevision_(baseRevision) {}

void SimulatedReconstructionWorker::submit(FramePacket frame) {
    frames_.push_back(std::move(frame));
    const FramePacket& latest = frames_.back();

    PreviewChunk preview;
    preview.worldRevision = baseRevision_;
    preview.chunk = addressFor({0.0, 0.0, 0.0}).key.chunk;
    preview.lod = 2;
    preview.vertices = {
        {-0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.0F, 1.0F, 0.0F, 0x64d8ffffU},
    };
    preview.indices = {0, 1, 2};
    previews_.push_back(std::move(preview));

    if (frames_.size() == 30U) {
        VoxelCell cell;
        cell.tsdf = -0.1F;
        cell.occupancy = 0.98F;
        cell.confidence = 0.97F;
        cell.semantic = SemanticClass::Structure;
        cell.lastObservedRevision = baseRevision_;
        WorldPatchPacket patch;
        patch.transactionId = "simulated-patch-" + latest.captureId;
        patch.baseRevision = baseRevision_;
        patch.affectedBounds = {{0.0, 0.0, 0.0}, {0.05, 0.05, 0.05}};
        patch.confidence = 0.97;
        patch.qualifiedFrames = 30;
        patch.evidenceSpanNs =
            latest.monotonicTimestampNs - frames_.front().monotonicTimestampNs;
        patch.distinctViewpoints = latest.metricDepth ? 1U : 2U;
        patch.metricDepth = latest.metricDepth;
        patch.poseStable = true;
        patch.edits.push_back(SetVoxelEdit{
            addressFor({0.0, 0.0, 0.0}).key, cell,
        });
        patches_.push_back(std::move(patch));
    }
}

std::optional<WorldPatchPacket> SimulatedReconstructionWorker::pollPatch() {
    if (patches_.empty()) return std::nullopt;
    WorldPatchPacket result = std::move(patches_.front());
    patches_.pop_front();
    return result;
}

std::optional<PreviewChunk> SimulatedReconstructionWorker::pollPreview() {
    if (previews_.empty()) return std::nullopt;
    PreviewChunk result = std::move(previews_.front());
    previews_.pop_front();
    return result;
}

} // namespace lumen
