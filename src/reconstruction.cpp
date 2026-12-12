#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <type_traits>

namespace lumen {
namespace {

struct EulerRotation {
    double pitchCosine{};
    double pitchSine{};
    double yawCosine{};
    double yawSine{};
    double rollCosine{};
    double rollSine{};
};

[[nodiscard]] EulerRotation eulerRotation(const Vec3& degrees) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double pitch = degrees.x * radians;
    const double yaw = degrees.y * radians;
    const double roll = degrees.z * radians;
    return {
        std::cos(pitch),
        std::sin(pitch),
        std::cos(yaw),
        std::sin(yaw),
        std::cos(roll),
        std::sin(roll),
    };
}

[[nodiscard]] Vec3 rotateEuler(
    const Vec3& value,
    const EulerRotation& rotation) {
    Vec3 result = value;
    result = {
        result.x,
        result.y * rotation.pitchCosine
            - result.z * rotation.pitchSine,
        result.y * rotation.pitchSine
            + result.z * rotation.pitchCosine,
    };
    result = {
        result.x * rotation.yawCosine
            + result.z * rotation.yawSine,
        result.y,
        -result.x * rotation.yawSine
            + result.z * rotation.yawCosine,
    };
    result = {
        result.x * rotation.rollCosine
            - result.y * rotation.rollSine,
        result.x * rotation.rollSine
            + result.y * rotation.rollCosine,
        result.z,
    };
    return result;
}

PatchAssessment assessEvidence(
    const WorldPatchPacket& patch, const PatchPolicy& policy, bool empty) {
    PatchAssessment result;
    bool reject = false;
    if (patch.transactionId.empty()) {
        result.reasons.push_back("missing_transaction_id");
        reject = true;
    }
    if (empty) {
        result.reasons.push_back("empty_patch");
        reject = true;
    }
    if (!std::isfinite(patch.confidence)
        || patch.confidence < 0.0 || patch.confidence > 1.0) {
        result.reasons.push_back("invalid_confidence");
        reject = true;
    } else if (patch.confidence < policy.minimumConfidence) {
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
        reject = true;
    }
    if (std::any_of(
            patch.edits.begin(), patch.edits.end(),
            [](const WorldEdit& edit) {
                return !std::holds_alternative<SetVoxelEdit>(edit)
                    && !std::holds_alternative<SetSurfaceEdit>(edit);
            })) {
        result.reasons.push_back("protected_world_edit");
        reject = true;
    }

    if (reject) {
        result.decision = PatchDecision::Reject;
    } else if (result.reasons.empty()) {
        result.decision = PatchDecision::Commit;
    } else {
        result.decision = PatchDecision::Pending;
    }
    return result;
}

} // namespace

PatchAssessment assessPatch(const WorldPatchPacket& patch, const PatchPolicy& policy) {
    return assessEvidence(patch, policy, patch.edits.empty());
}

PatchAssessment assessVoxelPatch(
    const WorldPatchPacket& evidence, const VoxelGrid& cells,
    const SpatialWorld& current, const PatchPolicy& policy) {
    if (!evidence.edits.empty()) {
        throw std::invalid_argument("A fused depth pass cannot include additional edits");
    }
    auto result = assessEvidence(evidence, policy, cells.empty());
    if (result.decision != PatchDecision::Commit) return result;
    std::string reason;
    for (const auto& [key, cell] : cells) {
        if (!reconstructionEditAllowed(SetVoxelEdit{key, cell}, current, reason)) {
            return {PatchDecision::Reject, {"protected_world_edit", std::move(reason)}};
        }
    }
    return result;
}

bool reconstructionEditAllowed(
    const WorldEdit& edit,
    const SpatialWorld& current,
    std::string& reason) {
    return std::visit(
        [&](const auto& typed) {
            using Edit = std::decay_t<decltype(typed)>;
            if constexpr (std::is_same_v<Edit, SetVoxelEdit>) {
                const auto existing = current.voxels.find(typed.key);
                if (existing != current.voxels.end()
                    && (existing->second.provenance
                            != Provenance::Reconstructed
                        || existing->second.locked)) {
                    reason = "protected_voxel";
                    return false;
                }
                if (typed.value) {
                    if (typed.value->provenance
                            != Provenance::Reconstructed
                        || typed.value->locked) {
                        reason = "protected_voxel";
                        return false;
                    }
                    reason.clear();
                    return true;
                }
                if (existing == current.voxels.end()
                    || existing->second.provenance
                        != Provenance::Reconstructed
                    || existing->second.locked) {
                    reason = "protected_voxel";
                    return false;
                }
                reason.clear();
                return true;
            } else if constexpr (
                std::is_same_v<Edit, SetSurfaceEdit>) {
                const auto existing = current.surfaces.find(typed.id);
                if (existing != current.surfaces.end()
                    && (existing->second.provenance
                            != Provenance::Reconstructed
                        || existing->second.semantic
                            != SemanticClass::Structure
                        || existing->second.locked
                        || existing->second.dynamic)) {
                    reason = "protected_surface";
                    return false;
                }
                if (typed.value) {
                    std::string surfaceReason;
                    if (typed.id != typed.value->id
                        || typed.value->provenance
                            != Provenance::Reconstructed
                        || typed.value->semantic
                            != SemanticClass::Structure
                        || typed.value->locked
                        || typed.value->dynamic
                        || !validateSurface(
                            *typed.value, surfaceReason)) {
                        reason = "protected_or_invalid_surface";
                        return false;
                    }
                    reason.clear();
                    return true;
                }
                if (existing == current.surfaces.end()
                    || existing->second.provenance
                        != Provenance::Reconstructed
                    || existing->second.semantic
                        != SemanticClass::Structure
                    || existing->second.locked
                    || existing->second.dynamic) {
                    reason = "protected_surface";
                    return false;
                }
                reason.clear();
                return true;
            } else {
                reason = "protected_world_edit";
                return false;
            }
        },
        edit);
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
    const double calibratedVerticalFov =
        intrinsics.verticalFovDegrees();
    const double verticalFov = calibratedVerticalFov > 0.0
        ? calibratedVerticalFov : 60.0;
    const double tangent = std::tan(verticalFov * 0.5 * 3.14159265358979323846 / 180.0);
    const double farM = intrinsics.farM > 0.0 ? intrinsics.farM : 30.0;
    const EulerRotation rotation =
        eulerRotation(camera.rotationEulerDegrees);
    const double horizontalScale = aspect * tangent;

    for (std::uint32_t y = 0; y < sampleHeight; ++y) {
        for (std::uint32_t x = 0; x < sampleWidth; ++x) {
            const double normalizedX =
                (2.0 * (static_cast<double>(x) + 0.5) / sampleWidth - 1.0)
                * horizontalScale;
            const double normalizedY =
                (1.0 - 2.0 * (static_cast<double>(y) + 0.5) / sampleHeight)
                * tangent;
            const Vec3 direction = normalized(rotateEuler(
                {normalizedX, normalizedY, 1.0}, rotation));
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

SparseTsdfFusion::SparseTsdfFusion(
    double truncationDistanceM,
    PrecisionLevel precision)
    : truncationDistanceM_(truncationDistanceM),
      precision_(precision) {
    if (!std::isfinite(truncationDistanceM_)
        || truncationDistanceM_ <= 0.0) {
        throw std::invalid_argument(
            "TSDF truncation distance must be positive");
    }
}

DepthSampleGrid depthSampleGrid(std::uint32_t width, std::uint32_t height) {
    const auto stepX = std::max(1U, width / 160U);
    const auto stepY = std::max(1U, height / 90U);
    return {stepX, stepY,
            width == 0U ? 0U : (width - 1U) / stepX + 1U,
            height == 0U ? 0U : (height - 1U) / stepY + 1U};
}

std::size_t SparseTsdfFusion::integrate(
    const SyntheticFrame& frame,
    const Pose& camera,
    const CameraIntrinsics& intrinsics,
    std::uint64_t observedRevision) {
    auto calibration = intrinsics;
    calibration.width = frame.width;
    calibration.height = frame.height;
    return integrateRanges(frame.depthM, Layout::Dense, camera, calibration, observedRevision);
}

std::size_t SparseTsdfFusion::integrateSamples(
    std::span<const float> ranges, const Pose& camera,
    const CameraIntrinsics& intrinsics, std::uint64_t observedRevision) {
    return integrateRanges(ranges, Layout::Sampled, camera, intrinsics, observedRevision);
}

std::size_t SparseTsdfFusion::integrateRanges(
    std::span<const float> ranges, Layout layout, const Pose& camera,
    const CameraIntrinsics& intrinsics, std::uint64_t observedRevision) {
    const auto grid = depthSampleGrid(intrinsics.width, intrinsics.height);
    const auto pixelCount = layout == Layout::Sampled ? grid.size()
        : static_cast<std::uint64_t>(intrinsics.width) * intrinsics.height;
    if (pixelCount == 0U || ranges.size() != pixelCount) {
        throw std::invalid_argument(
            "TSDF depth dimensions do not match the frame");
    }
    if (!finite(camera.position)
        || !finite(camera.rotationEulerDegrees)) {
        throw std::invalid_argument(
            "TSDF camera pose must be finite");
    }

    const bool calibrated =
        std::isfinite(intrinsics.focalX)
        && std::isfinite(intrinsics.focalY)
        && intrinsics.focalX > 0.0
        && intrinsics.focalY > 0.0;
    const double principalX =
        calibrated ? intrinsics.principalX
                   : static_cast<double>(intrinsics.width) * 0.5;
    const double principalY =
        calibrated ? intrinsics.principalY
                   : static_cast<double>(intrinsics.height) * 0.5;
    const double fallbackFocal =
        static_cast<double>(intrinsics.height)
        / (2.0 * std::tan(
            60.0 * 0.5 * 3.14159265358979323846 / 180.0));
    const double focalX =
        calibrated ? intrinsics.focalX : fallbackFocal;
    const double focalY =
        calibrated ? intrinsics.focalY : fallbackFocal;
    const double nearM =
        intrinsics.nearM > 0.0 ? intrinsics.nearM : 0.05;
    const double farM =
        intrinsics.farM > nearM ? intrinsics.farM : 30.0;
    const double stepM = voxelSize(precision_);
    const EulerRotation rotation =
        eulerRotation(camera.rotationEulerDegrees);
    const std::size_t rowStride = layout == Layout::Sampled ? grid.columns
        : static_cast<std::size_t>(grid.stepY) * intrinsics.width;
    const std::size_t colStride = layout == Layout::Sampled ? 1U : grid.stepX;
    std::size_t integratedRays{};

    for (std::uint32_t row = 0; row < grid.rows; ++row) {
        const auto y = row * grid.stepY;
        for (std::uint32_t col = 0; col < grid.columns; ++col) {
            const auto x = col * grid.stepX;
            const float measured = ranges[row * rowStride + col * colStride];
            const double depth = static_cast<double>(measured);
            if (!std::isfinite(depth)
                || depth < nearM || depth > farM) {
                continue;
            }
            const Vec3 direction = normalized(rotateEuler({
                (static_cast<double>(x) + 0.5 - principalX) / focalX,
                (principalY - static_cast<double>(y) - 0.5) / focalY,
                1.0,
            }, rotation));
            const double first =
                std::max(nearM, depth - truncationDistanceM_);
            const double last =
                std::min(farM, depth + truncationDistanceM_);
            for (double distanceM = first;
                 distanceM <= last + stepM * 0.25;
                 distanceM += stepM) {
                const VoxelKey key = addressFor(
                    camera.position + direction * distanceM,
                    precision_).key;
                Accumulator& accumulator = accumulators_[key];
                accumulator.tsdfSum += std::clamp(
                    (depth - distanceM) / truncationDistanceM_,
                    -1.0, 1.0);
                ++accumulator.samples;
                accumulator.lastObservedRevision =
                    std::max(
                        accumulator.lastObservedRevision,
                        observedRevision);
                if (std::abs(depth - distanceM)
                    <= stepM * 0.75) {
                    accumulator.surfaceObserved = true;
                }
            }
            ++integratedRays;
        }
    }
    return integratedRays;
}

void SparseTsdfFusion::clear() {
    accumulators_.clear();
}

VoxelGrid SparseTsdfFusion::voxels() const {
    // Sort pointers rather than allocating another tree or shifting full
    // cells in random insertion order. The accumulator is immutable here.
    using Entry = decltype(accumulators_)::value_type;
    std::vector<const Entry*> ordered;
    ordered.reserve(accumulators_.size());
    for (const auto& entry : accumulators_) {
        if (entry.second.samples != 0U) ordered.push_back(&entry);
    }
    std::sort(ordered.begin(), ordered.end(), [](const Entry* left, const Entry* right) {
        return left->first < right->first;
    });
    VoxelGrid result;
    for (const auto* entry : ordered) {
        const auto& [key, accumulator] = *entry;
        VoxelCell cell;
        cell.tsdf = static_cast<float>(
            accumulator.tsdfSum
            / static_cast<double>(accumulator.samples));
        cell.occupancy =
            accumulator.surfaceObserved ? 0.98F : 0.0F;
        cell.confidence = static_cast<float>(std::min(
            1.0,
            static_cast<double>(accumulator.samples) / 30.0));
        cell.semantic = accumulator.surfaceObserved
            ? SemanticClass::Structure
            : SemanticClass::Unknown;
        cell.lastObservedRevision =
            accumulator.lastObservedRevision;
        cell.provenance = Provenance::Reconstructed;
        result.emplace(key, cell);
    }
    return result;
}

std::vector<WorldEdit> SparseTsdfFusion::edits() const {
    const auto fused = voxels();
    std::vector<WorldEdit> result;
    result.reserve(fused.size());
    for (const auto& [key, cell] : fused) {
        result.emplace_back(SetVoxelEdit{key, cell});
    }
    return result;
}

ReconstructionCoordinator::ReconstructionCoordinator(
    IWorldStore& store, PatchPolicy policy)
    : store_(store), policy_(policy) {}

PatchAssessment ReconstructionCoordinator::submit(const WorldPatchPacket& patch) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (patch.baseRevision != snapshot.revision) {
        return {PatchDecision::Reject, {"stale_base_revision"}};
    }
    for (const WorldEdit& edit : patch.edits) {
        std::string reason;
        if (!reconstructionEditAllowed(
                edit, *snapshot.world, reason)) {
            return {
                PatchDecision::Reject,
                {"protected_world_edit", std::move(reason)},
            };
        }
    }
    PatchAssessment assessment = assessPatch(patch, policy_);
    if (assessment.decision == PatchDecision::Commit) {
        const WorldSnapshot committed = store_.apply({
            patch.transactionId,
            "reconstruction",
            0,
            patch.edits,
        });
        automaticWorlds_[committed.revision] = committed.world;
        automaticWorlds_.erase(automaticWorlds_.upper_bound(committed.revision),
                               automaticWorlds_.end());
        pending_.erase(patch.transactionId);
    } else if (assessment.decision == PatchDecision::Pending) {
        pending_[patch.transactionId] = patch;
    }
    return assessment;
}

std::optional<WorldSnapshot> ReconstructionCoordinator::undoAutomaticPatch() {
    const WorldSnapshot current = store_.snapshot();
    const auto automatic = automaticWorlds_.find(current.revision);
    if (automatic == automaticWorlds_.end()
        || current.world != automatic->second.lock()
        || !store_.canUndo()) {
        return std::nullopt;
    }
    return store_.undo();
}

SimulatedReconstructionWorker::SimulatedReconstructionWorker(std::uint64_t baseRevision)
    : baseRevision_(baseRevision) {}

void SimulatedReconstructionWorker::submit(FramePacket frame) {
    ++submittedFrames_;
    if (submittedFrames_ == 1U) {
        firstTimestampNs_ = frame.monotonicTimestampNs;
    }

    PreviewChunk preview;
    preview.worldRevision = baseRevision_;
    preview.previewRevision = nextPreviewRevision_++;
    preview.chunk = addressFor({0.0, 0.0, 0.0}).key.chunk;
    preview.lod = 2;
    preview.vertices = {
        {-0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.0F, 1.0F, 0.0F, 0x64d8ffffU},
    };
    preview.indices = {0, 1, 2};
    previews_.push_back(std::move(preview));

    if (submittedFrames_ == 30U) {
        VoxelCell cell;
        cell.tsdf = -0.1F;
        cell.occupancy = 0.98F;
        cell.confidence = 0.97F;
        cell.semantic = SemanticClass::Structure;
        cell.lastObservedRevision = baseRevision_;
        WorldPatchPacket patch;
        patch.transactionId = "simulated-patch-" + frame.captureId;
        patch.baseRevision = baseRevision_;
        patch.affectedBounds = {{0.0, 0.0, 0.0}, {0.05, 0.05, 0.05}};
        patch.confidence = 0.97;
        patch.qualifiedFrames = 30;
        patch.evidenceSpanNs =
            frame.monotonicTimestampNs - firstTimestampNs_;
        patch.distinctViewpoints = frame.metricDepth ? 1U : 2U;
        patch.metricDepth = frame.metricDepth;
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
